import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,readdir,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {examineWalk} from '../checks/walk-accept.js';
import {validateWalkReport,walkHeadline} from '../checks/walk-report.js';
import {startChromium} from '../checks/browser.js';
import {build} from '../release/bundle.js';
import {startVenue} from '../schedule/http.js';

let folder,run,outputDir;
before(async () => {
  folder = await mkdtemp(path.join(os.tmpdir(),'festival-walk-browser-'));
  run = await examineWalk({output:folder});
  outputDir = run.directory;
});
after(() => rm(folder,{recursive:true,force:true}));

test('real Chromium compares normal, detour and one-way cases on both builds',()=>{
  const report = run.report;
  assert.equal(report.schema,'festival-walk-report/1');
  assert.equal(report.pass,true,JSON.stringify(report.results.map(r=>r.cases.map(c=>c.checks.filter(x=>!x.pass)))));
  assert.deepEqual(report.results.map(result=>result.footprint.mode),['full','split']);
  assert.ok(report.comparison,'两套产物需要比对业务观察一致');
  assert.equal(report.comparison.cases.length,3);
  for (const result of report.results) {
    assert.deepEqual(result.cases.map(item=>item.spec.case),['normal','detour','oneway']);
    for (const item of result.cases) {
      assert.ok(item.pass,'工况预算/业务检查失败：' + item.spec.name);
      if (item.spec.case !== 'normal') {
        assert.ok(item.metrics.walkPropagationMs.p50 > 0);
        assert.ok(item.metrics.walkPropagationMs.p90 <= result.limits.walkPropagationMs);
      }
    }
  }
  const split = report.evidence.find(item => item.manifest.mode === 'split');
  const full = report.evidence.find(item => item.manifest.mode === 'full');
  for (const evidence of [split,full]) {
    const normal = evidence.samples.find(sample => sample.case === 'normal');
    const detour = evidence.samples.find(sample => sample.case === 'detour');
    const oneway = evidence.samples.find(sample => sample.case === 'oneway');
    assert.equal(normal.observed.after.segment.routeKey,'ch-main');
    assert.equal(normal.requestFacts.snapshot.status,200);
    assert.equal(normal.walkLive.changes,0);
    assert.equal(detour.observed.after.segment.verdict,'ok');
    assert.equal(detour.observed.after.segment.rerouted,'true');
    assert.equal(detour.observed.after.segment.routeKey,'ch-court-hall+ch-court-gallery');
    assert.equal(detour.observed.after.windows[0].mode,'closed');
    assert.equal(detour.observed.after.windows[0].start,'545');
    assert.equal(detour.requestFacts.change[0].method,'POST');
    assert.equal(detour.requestFacts.change[0].status,200);
    assert.ok(detour.propagationMs > 0);
    assert.equal(detour.walkLive.changes,1);
    assert.equal(oneway.observed.after.windows[0].mode,'exit-only');
    assert.equal(oneway.observed.after.windows[0].dir,'gallery->hall');
    assert.equal(oneway.requestFacts.scheduleChanges,0);
    // 实际请求清单中包含步行图、通路变更与独立实时通道。
    assert.ok(detour.requests.some(row => row.path === '/api/walk' && row.method === 'GET' && row.status === 200));
    assert.ok(detour.requests.some(row => row.path === '/api/walk-change' && row.method === 'POST' && row.status === 200));
    assert.ok(detour.requests.some(row => row.path === '/api/walk-live'));
  }
  // 两套构建的业务观察逐样本一致。
  for (const sample of split.samples) {
    const match = full.samples.find(item => item.name === sample.name && item.number === sample.number);
    assert.deepEqual(match.observed,sample.observed);
  }
});

test('walk report persists and re-validates actual Chromium evidence',async()=>{
  assert.deepEqual(JSON.parse(await readFile(path.join(outputDir,'walk-report.json'),'utf8')),run.report);
  assert.equal(await readFile(path.join(outputDir,'walk-summary.txt'),'utf8'),walkHeadline(run.report));
  assert.equal(validateWalkReport(run.report).length,2);
  const files = await readdir(outputDir);
  assert.ok(files.includes('walk-report.json') && files.includes('walk-summary.txt'));
  assert.ok(!files.some(file=>file.startsWith('.festival-walk-')));
});

test('browse-only audience never downloads the walking graph or plan chunk',async()=>{
  const directory = path.join(folder,'browse-only');
  await build(directory);
  const server = await startVenue(directory);
  const browser = await startChromium();
  const errors = [];
  try {
    const page = await browser.newPage({viewport:{width:390,height:844}});
    page.on('pageerror',error => errors.push(error.message));
    page.on('response',response => { if (response.status() >= 400) errors.push(response.status()+' '+response.url()); });
    await page.goto(server.url);
    await page.waitForFunction(() => document.body.dataset.ready === 'true');
    await page.waitForFunction(() => document.body.dataset.live === 'online');
    await page.locator('#category').selectOption('exhibit');
    await page.locator('#filter').click();
    await page.locator('#category').selectOption('');
    await page.locator('#filter').click();
    await page.locator('[data-session]').first().waitFor();

    assert.equal(server.requests.some(row => row.path === '/api/walk' || row.path === '/api/walk-live'),false);
    const jsPaths = await page.evaluate(() => performance.getEntriesByType('resource')
      .filter(entry => entry.name.endsWith('.js')).map(entry => new URL(entry.name).pathname));
    assert.deepEqual(jsPaths,['/' + server.manifest.entry]);
    assert.equal(await page.locator('#walk-open').count(),0);
    assert.equal(await page.locator('#plan-open').count(),1);

    await page.locator('[data-pick="opening"]').click();
    await page.locator('[data-pick="curator"]').click();
    await page.locator('#plan-open').click();
    await page.locator('#walk-segments [data-walk-segment]').waitFor({timeout:15000});
    await page.waitForFunction(() => performance.getEntriesByType('resource')
      .some(entry => entry.name.includes('/api/walk')),null,{timeout:15000});
    assert.ok(server.requests.some(row => row.path === '/api/walk' && row.status === 200));
    const plannerLoaded = await page.evaluate(() => performance.getEntriesByType('resource')
      .some(entry => entry.name.includes('/planner-')));
    assert.ok(plannerLoaded);
    assert.equal(errors.length,0,errors.join('、'));
  } finally {
    await browser.close();
    await server.stop();
  }
});
