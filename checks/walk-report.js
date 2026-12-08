import {isDeepStrictEqual} from 'node:util';
import {promises as fs} from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {buildImpact,checkBuild} from '../release/bundle.js';
import {percentile} from './report.js';

export const walkLimits = Object.freeze({
  initialGzip:14000,allGzip:32000,walkPlanGzip:12000,
  walkPropagationMs:7000,walkSnapshotBytes:16000,walkBlockingMs:800,
});

function budgets(input) {
  const values = {...walkLimits,...input};
  for (const [metric,value] of Object.entries(values)) {
    if (!Object.hasOwn(walkLimits,metric) || !Number.isFinite(value) || value < 0) {
      throw new Error('步行预算无效 ' + metric);
    }
  }
  return values;
}

function metricStats(values) {
  const finite = values.map(value => Number(value) ?? 0);
  return {count:finite.length,p50:percentile(finite,.5),p90:percentile(finite,.9),max:Math.max(...finite)};
}

function verifySample(sample,spec,manifest) {
  if (sample.case !== spec.case || sample.name !== spec.name) throw new Error('步行样本工况不匹配');
  const facts = sample.requestFacts;
  if (!facts?.snapshot || facts.snapshot.status !== 200) throw new Error('观众未取得步行图快照');
  if (facts.snapshot.method !== 'GET') throw new Error('步行图必须经 GET /api/walk 加载');
  if (facts.scheduleChanges !== 0) throw new Error('通路安排不得触发赛程变更请求');
  if (spec.case === 'normal') {
    if (sample.propagationMs !== null || sample.walkLive.changes !== 0) {
      throw new Error('正常工况不应出现通路变更传播');
    }
    if (facts.change.length !== 0) throw new Error('正常工况不应发布通路安排');
  } else {
    if (!(sample.propagationMs > 0) || sample.propagationMs > 60000) {
      throw new Error('变更传播耗时未实测到');
    }
    const change = facts.change[0];
    if (!change || change.method !== 'POST' || change.status !== 200) {
      throw new Error('缺少真实的 /api/walk-change POST 成功请求');
    }
    if (sample.walkLive.changes !== 1 || sample.walkLive.connections < 1) {
      throw new Error('通路实时广播计数不符：' + JSON.stringify(sample.walkLive));
    }
    if (!sample.deskFacts?.descriptions?.some(phase => phase.name === 'walk')) {
      throw new Error('场务通路面板未按功能分块加载');
    }
  }
  const planScripts = sample.guestFacts.resources
    .filter(item => item.name.endsWith('.js') && item.stage === 'plan').map(item => item.name);
  if (sample.mode === 'split') {
    // 拆分模式下步行引擎随计划分块在打开计划时才下载。
    if (!planScripts.includes(manifest.features.plan)) {
      throw new Error('split 计划阶段未加载计划功能分块');
    }
    if (planScripts.some(name => name === manifest.features.dispatch)) {
      throw new Error('观众计划阶段意外加载场务赛程分块');
    }
  } else if (manifest.features.plan !== manifest.entry) {
    throw new Error('full 模式计划功能应内联到首屏入口');
  }
}

export function judgeWalk(manifest,specs,samples,overrides) {
  const limits = budgets(overrides);
  const footprint = buildImpact(manifest);
  const assetChecks = [
    {name:'initialGzip',value:footprint.initialGzip,limit:limits.initialGzip,pass:footprint.initialGzip <= limits.initialGzip},
    {name:'allGzip',value:footprint.allGzip,limit:limits.allGzip,pass:footprint.allGzip <= limits.allGzip},
    {name:'walkPlanGzip',value:footprint.planGzip,limit:limits.walkPlanGzip,pass:footprint.planGzip <= limits.walkPlanGzip},
  ];
  if (samples.some(sample => sample.build !== manifest.id || sample.mode !== manifest.mode ||
      !specs.some(spec => spec.name === sample.name))) {
    throw new Error('步行样本构建不匹配');
  }
  const cases = specs.map(spec => {
    const population = samples.filter(sample => sample.name === spec.name);
    const ids = new Set(population.map(sample => sample.number));
    const browsers = new Set(population.map(sample => sample.browser));
    if (ids.size !== spec.samples || ids.size !== population.length ||
        [...ids].some(id => !Number.isInteger(id) || id < 1 || id > spec.samples) || browsers.size !== 1) {
      throw new Error('步行样本重复、不完整或浏览器混用');
    }
    for (const sample of population) verifySample(sample,spec,manifest);
    const metrics = {
      walkSnapshotBytes:metricStats(population.map(sample => sample.requestFacts.snapshot.bytes)),
      planMs:metricStats(population.map(sample => sample.guestFacts.descriptions
        .find(phase => phase.name === 'plan')?.elapsed ?? 0)),
      blockingMs:metricStats(population.map(sample => sample.guestFacts.blocking)),
    };
    if (spec.case !== 'normal') {
      metrics.walkPropagationMs = metricStats(population.map(sample => sample.propagationMs));
      metrics.deskWalkMs = metricStats(population.map(sample => sample.deskFacts.descriptions
        .find(phase => phase.name === 'walk')?.elapsed ?? 0));
    }
    const checks = Object.keys(metrics).filter(name => Object.hasOwn(limits,name))
      .map(name => ({name,value:metrics[name].p90,limit:limits[name],pass:metrics[name].p90 <= limits[name]}));
    return {spec,browser:[...browsers][0],metrics,checks,pass:checks.every(check => check.pass)};
  });
  return {footprint,limits,assetChecks,cases,pass:assetChecks.every(check => check.pass) && cases.every(item => item.pass)};
}

export function pairWalk(left,right,baseline,candidate) {
  if (left.cases.length !== right.cases.length || baseline.length !== candidate.length) {
    throw new Error('步行工况数不一致');
  }
  const cases = left.cases.map((item,index) => {
    const other = right.cases[index];
    if (item.browser !== other.browser || !isDeepStrictEqual(item.spec,other.spec)) {
      throw new Error('步行工况或浏览器不一致');
    }
    for (const sample of baseline.filter(row => row.name === item.spec.name)) {
      const match = candidate.find(row => row.name === sample.name && row.number === sample.number);
      if (!match || !isDeepStrictEqual(sample.observed,match.observed)) {
        throw new Error('两套产物的步行业务结果发生变化');
      }
    }
    return {
      name:item.spec.name,case:item.spec.case,
      diff:Object.fromEntries(Object.entries(item.metrics).map(([key,value]) =>
        [key,other.metrics[key].p90 - value.p90])),
    };
  });
  return {cases,homeGzipDelta:right.footprint.initialGzip - left.footprint.initialGzip,
    totalGzipDelta:right.footprint.allGzip - left.footprint.allGzip};
}

export function walkHeadline(report) {
  const lines = ['步行通路 Chromium 比对结果',report.pass ? '预算与业务结果通过' : '存在失败或预算超限'];
  for (const result of report.results) {
    lines.push('',result.footprint.mode + ' ' + result.footprint.id);
    lines.push(...result.assetChecks.map(check => '  ' + (check.pass ? 'PASS ' : 'FAIL ') +
      check.name + ' ' + check.value.toFixed(2) + ' / ' + check.limit));
    for (const item of result.cases) {
      lines.push(item.spec.name + ' [' + item.spec.case + '] Chromium ' + item.browser);
      for (const check of item.checks) {
        lines.push('  ' + (check.pass ? 'PASS ' : 'FAIL ') + check.name +
          ' p90=' + check.value.toFixed(2) + ' / ' + check.limit);
      }
      const propagation = item.metrics.walkPropagationMs;
      if (propagation) lines.push('  变更→提示传播 p50=' + propagation.p50.toFixed(1) +
        'ms p90=' + propagation.p90.toFixed(1) + 'ms max=' + propagation.max.toFixed(1) + 'ms');
    }
  }
  if (report.comparison) {
    lines.push('','split/full 业务观察一致；首屏 gzip 差值 ' + report.comparison.homeGzipDelta + ' 字节');
    for (const item of report.comparison.cases) {
      lines.push(item.name,...Object.entries(item.diff).map(([name,value]) => '  ' + name + ' ' + value.toFixed(2)));
    }
  }
  return lines.join('\n') + '\n';
}

export async function persistWalk(folder,report) {
  validateWalkReport(report);
  await fs.mkdir(folder,{recursive:true});
  const temp = await fs.mkdtemp(path.join(folder,'.festival-walk-'));
  const out = path.join(folder,randomUUID());
  try {
    await fs.writeFile(path.join(temp,'walk-report.json'),JSON.stringify(report,null,2) + '\n');
    await fs.writeFile(path.join(temp,'walk-summary.txt'),walkHeadline(report));
    await fs.rename(temp,out);
    return out;
  } finally {
    await fs.rm(temp,{recursive:true,force:true});
  }
}

export function validateWalkReport(report) {
  if (!report || report.schema !== 'festival-walk-report/1' ||
      !Array.isArray(report.results) || !Array.isArray(report.evidence) ||
      !report.results.length || report.results.length > 2 ||
      report.results.length !== report.evidence.length || !Array.isArray(report.cases)) {
    throw new Error('步行报告结构无效');
  }
  const specs = report.cases;
  const results = report.evidence.map(({manifest,samples},i) => {
    const result = report.results[i];
    const copy = judgeWalk(checkBuild(manifest),specs,samples,result.limits);
    if (!isDeepStrictEqual(copy,result)) throw new Error('步行报告统计与采样不一致');
    return copy;
  });
  const relation = results.length === 2
    ? pairWalk(results[0],results[1],report.evidence[0].samples,report.evidence[1].samples) : null;
  if (!isDeepStrictEqual(relation,report.comparison) ||
      report.pass !== results.every(result => result.pass)) {
    throw new Error('步行报告总体结论不一致');
  }
  return results;
}
