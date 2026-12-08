import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {build} from '../release/bundle.js';
import {startWalkChromium,performWalk,WALK_CASES,normalizeWalkSpec} from './walk-browser.js';
import {judgeWalk,pairWalk,persistWalk} from './walk-report.js';

export async function examineWalk({cases=WALK_CASES,output='reports/walk',limits,modes=['full','split'],samples}={}) {
  const specs = cases.map(value => {
    const spec = normalizeWalkSpec(value);
    return samples === undefined ? spec : {...spec,samples:Number.isInteger(samples) && samples >= 1 && samples <= 5 ? samples : spec.samples};
  });
  if (!Array.isArray(modes) || !modes.length || new Set(modes).size !== modes.length ||
      modes.some(mode => !['full','split'].includes(mode))) {
    throw new Error('步行构建组合无效');
  }
  const home = await mkdtemp(path.join(os.tmpdir(),'festival-walk-'));
  let browser;
  try {
    const records = [];
    for (const mode of modes) {
      const location = path.join(home,mode);
      records.push({location,manifest:await build(location,mode),samples:[]});
    }
    browser = await startWalkChromium();
    for (const spec of specs) {
      for (let i = 1; i <= spec.samples; i++) {
        for (const record of records) {
          record.samples.push(await performWalk(browser,record.location,spec,i));
        }
      }
    }
    const results = records.map(record => judgeWalk(record.manifest,specs,record.samples,limits));
    const evidence = records.map(({manifest,samples}) => ({manifest,samples}));
    const comparison = results.length === 2
      ? pairWalk(results[0],results[1],evidence[0].samples,evidence[1].samples) : null;
    const report = {
      schema:'festival-walk-report/1',
      at:new Date().toISOString(),
      cases:specs,
      results,evidence,comparison,
      pass:results.every(result => result.pass),
    };
    const directory = await persistWalk(output,report);
    return {report,directory};
  } finally {
    try {
      if (browser) await browser.close();
    } finally {
      await rm(home,{recursive:true,force:true});
    }
  }
}
