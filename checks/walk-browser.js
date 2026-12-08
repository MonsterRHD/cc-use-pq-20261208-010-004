import {chromium} from 'playwright-core';
import {access} from 'node:fs/promises';
import {startVenue} from '../schedule/http.js';
import {openPage} from './browser.js';
import {readPageMetrics,stageFacts} from './metrics.js';

const exec = '/ms-playwright/chromium-1194/chrome-linux/chrome';

export const WALK_CASES = Object.freeze([
  {name:'walk-normal',case:'normal',width:820,height:760,latency:20,kbps:12000,cpu:1,samples:1},
  {name:'walk-detour',case:'detour',width:820,height:760,latency:20,kbps:12000,cpu:1,samples:1},
  {name:'walk-oneway',case:'oneway',width:820,height:760,latency:20,kbps:12000,cpu:1,samples:1},
]);

export async function startWalkChromium() {
  await access(exec);
  return chromium.launch({executablePath:exec,headless:true,timeout:15000,
    args:['--no-sandbox','--disable-dev-shm-usage','--disable-background-networking']});
}

export function normalizeWalkSpec(value) {
  if (!value || !/^[a-z][a-z0-9-]{0,39}$/.test(value.name) ||
      !['normal','detour','oneway'].includes(value.case)) {
    throw new Error('步行工况模式无效');
  }
  const limit = (input,min,max,name,integer=true) => {
    if (!Number.isFinite(input) || input < min || input > max || (integer && !Number.isInteger(input))) {
      throw new Error('无效步行工况 ' + name);
    }
    return input;
  };
  return {
    name:value.name,case:value.case,
    width:limit(value.width ?? 820,320,1920,'width'),
    height:limit(value.height ?? 760,400,1440,'height'),
    latency:limit(value.latency ?? 20,0,1000,'latency'),
    kbps:limit(value.kbps ?? 12000,128,100000,'kbps'),
    cpu:limit(value.cpu ?? 1,1,8,'cpu',false),
    samples:limit(value.samples ?? 1,1,5,'samples'),
  };
}

async function frameSettle(page) {
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
}

export async function readWalkState(page) {
  return page.evaluate(() => {
    const segment = document.querySelector('#walk-segments [data-walk-segment]');
    const routes = [...document.querySelectorAll('#walk-segments [data-walk-route]')].map(el => ({
      role:el.dataset.walkRoute,key:el.dataset.routeKey,arrival:el.dataset.arrival,
      walk:el.dataset.walk,wait:el.dataset.wait,departBy:el.dataset.departBy,timing:el.dataset.timing,
      text:el.textContent,
    }));
    const windows = [...document.querySelectorAll('#walk-segments [data-walk-window]')].map(el => ({
      edge:el.dataset.edge,mode:el.dataset.mode,dir:el.dataset.dir,
      start:el.dataset.start,end:el.dataset.end,text:el.textContent,
    }));
    return {
      possible:document.getElementById('itinerary')?.dataset.possible ?? null,
      selected:document.getElementById('itinerary')?.dataset.selected ?? null,
      bodyVersion:document.body.dataset.version,
      stops:[...document.querySelectorAll('[data-stop]')].map(el => el.dataset.stop),
      segment:segment ? {...segment.dataset,text:segment.textContent} : null,
      routes,windows,
    };
  });
}

function assertState(spec,state,when) {
  const fail = message => { throw new Error('步行工况 ' + spec.name + '（' + when + '）：' + message); };
  if (state.possible !== 'true') fail('计划应保持可行并保留选择，实际 possible=' + state.possible);
  if (JSON.stringify(state.stops) !== JSON.stringify(['opening','curator'])) {
    fail('场次选择被通路变更影响：' + JSON.stringify(state.stops));
  }
  if (state.bodyVersion !== '1') fail('通路安排不得改变赛程版本：' + state.bodyVersion);
  const seg = state.segment;
  if (!seg) fail('缺少衔接提示');
  const rec = state.routes.find(route => route.role === 'recommended');
  if (!rec) fail('缺少推荐路线');
  if (spec.case === 'normal') {
    if (seg.verdict !== 'ok' || seg.routeKey !== 'ch-main' || seg.rerouted !== 'false') {
      fail('正常情形应推荐中央连廊原路：' + JSON.stringify(seg));
    }
    if (rec.arrival !== '564' || rec.walk !== '14' || rec.departBy !== '556') {
      fail('正常路线时刻不符：' + JSON.stringify(rec));
    }
    if (state.windows.length !== 0) fail('正常情形不应出现通路限制时段');
    if (!seg.text.includes('中央连廊') || !seg.text.includes('竞赛大厅正门') || !seg.text.includes('交流展厅正门')) {
      fail('正常提示缺少入口/通道信息：' + seg.text);
    }
  } else if (spec.case === 'detour') {
    if (seg.verdict !== 'ok' || seg.rerouted !== 'true' ||
        seg.routeKey !== 'ch-court-hall+ch-court-gallery') {
      fail('临时绕行应推荐庭院环线：' + JSON.stringify(seg));
    }
    if (rec.arrival !== '568' || rec.walk !== '18' || rec.departBy !== '552') {
      fail('绕远路线时刻不符：' + JSON.stringify(rec));
    }
    const window = state.windows.find(item => item.edge === 'ch-main');
    if (!window || window.mode !== 'closed' || window.start !== '545' || window.end !== '575') {
      fail('缺少中央连廊封闭有效时段证据：' + JSON.stringify(state.windows));
    }
    const usual = state.routes.find(route => route.role === 'usual');
    if (!usual || usual.arrival !== '589') fail('原路等待抵达应按 589（09:49）比较：' + JSON.stringify(usual));
    for (const fragment of ['09:28','09:49','庭院','09:05–09:35']) {
      if (!seg.text.includes(fragment)) fail('改线提示缺少比较依据「' + fragment + '」：' + seg.text);
    }
  } else if (spec.case === 'oneway') {
    if (seg.verdict !== 'ok' || seg.rerouted !== 'true' ||
        seg.routeKey !== 'ch-court-hall+ch-court-gallery') {
      fail('单向不通应改走庭院环线：' + JSON.stringify(seg));
    }
    const window = state.windows.find(item => item.edge === 'ch-main');
    if (!window || window.mode !== 'exit-only' || window.dir !== 'gallery->hall' ||
        window.start !== '545' || window.end !== '575') {
      fail('缺少只出不进方向时段证据：' + JSON.stringify(state.windows));
    }
    if (!seg.text.includes('只出不进') || !seg.text.includes('交流展厅') || !seg.text.includes('竞赛大厅')) {
      fail('单向提示缺少方向说明：' + seg.text);
    }
  }
}

async function publishWalk(page,kind) {
  await page.locator('#walk-edge option[value="ch-main"]').waitFor({state:'attached',timeout:15000});
  await page.locator('#walk-edge').selectOption('ch-main');
  await page.locator('#walk-mode').selectOption(kind === 'oneway' ? 'exit-only' : 'closed');
  if (kind === 'oneway') {
    await page.locator('#walk-dir option[value="gallery->hall"]').waitFor({state:'attached',timeout:15000});
    await page.locator('#walk-dir').selectOption('gallery->hall');
  }
  await page.locator('#walk-start').fill('09:05');
  await page.locator('#walk-end').fill('09:35');
  await page.locator('#walk-reason').fill(kind === 'oneway'
    ? '中央连廊临时改为只出不进' : '中央连廊临时封闭，观众改走庭院环线');
}

function walkRequestFacts(requests) {
  const pick = path => requests.filter(row => row.path === path)
    .map(row => ({method:row.method,status:row.status,bytes:row.bytes ?? 0}));
  return {
    snapshot:get(pick('/api/walk')),
    change:pick('/api/walk-change'),
    live:pick('/api/walk-live'),
    scheduleChanges:requests.filter(row => row.path === '/api/change').length,
    program:pick('/api/program').length,
  };
  function get(list) { return list[0] ?? null; }
}

export async function performWalk(browser,directory,spec,number) {
  const server = await startVenue(directory,spec);
  const instances = [];
  const errors = [];
  let propagationMs = null;
  let deskPostMs = null;
  try {
    const guest = await openPage(browser,server,spec,false,errors);
    instances.push(guest);
    await guest.page.locator('[data-pick="opening"]').click();
    await guest.page.locator('[data-pick="curator"]').click();
    await guest.page.locator('#plan-open').click();
    await guest.page.locator('#walk-segments [data-walk-segment]').waitFor({timeout:15000});
    await guest.page.locator('#itinerary[data-possible="true"]').waitFor();
    await frameSettle(guest.page);
    const before = await readWalkState(guest.page);
    // 发布任何通路安排之前，三种工况的观众侧都应是同一个正常基线。
    assertState({...spec,case:'normal'},before,'变更前');
    let after = before;

    let deskFacts = null;
    if (spec.case !== 'normal') {
      const desk = await openPage(browser,server,spec,true,errors);
      instances.push(desk);
      await desk.page.locator('#walk-open').click();
      await desk.page.locator('#walk-form').waitFor({timeout:15000});
      await publishWalk(desk.page,spec.case);
      const started = performance.now();
      await desk.page.locator('#walk-submit').click();
      await desk.page.locator('#walk-result[data-published="2"]').waitFor({timeout:15000});
      await guest.page.waitForFunction(kind => {
        const seg = document.querySelector('#walk-segments [data-walk-segment]');
        const window = document.querySelector('#walk-segments [data-walk-window]');
        return Boolean(seg && seg.dataset.verdict === 'ok' && seg.dataset.rerouted === 'true' &&
          window && window.dataset.edge === 'ch-main' &&
          window.dataset.mode === (kind === 'oneway' ? 'exit-only' : 'closed'));
      },spec.case,{timeout:15000});
      propagationMs = performance.now() - started;
      await frameSettle(guest.page);
      after = await readWalkState(guest.page);
      assertState(spec,after,'变更后');
      deskPostMs = await desk.page.evaluate(() => performance.getEntriesByType('resource')
        .filter(entry => entry.name.includes('/api/walk-change'))
        .map(entry => entry.duration));
      const deskRaw = await desk.page.evaluate(readPageMetrics);
      deskFacts = stageFacts(deskRaw,server.manifest,[
        {name:'home',end:'program-ready'},
        {name:'walk',begin:'walk-begin',end:'walk-ready'},
      ]);
    }

    const guestRaw = await guest.page.evaluate(readPageMetrics);
    const guestFacts = stageFacts(guestRaw,server.manifest,[
      {name:'home',end:'program-ready'},
      {name:'plan',begin:'plan-begin',end:'plan-ready'},
    ]);
    const walkTiming = await guest.page.evaluate(() => performance.getEntriesByType('resource')
      .filter(entry => entry.name.split('?')[0].endsWith('/api/walk'))
      .map(entry => ({duration:entry.duration,transfer:entry.transferSize,decoded:entry.decodedBodySize})));
    if (errors.length) throw new Error('真实步行页面失败：' + errors.join('、'));
    return {
      build:server.manifest.id,mode:server.manifest.mode,browser:browser.version(),
      name:spec.name,case:spec.case,number,
      observed:{before,after},
      propagationMs,deskPostMs:Array.isArray(deskPostMs) ? deskPostMs[0] ?? null : deskPostMs,
      walkTiming,guestFacts,deskFacts,
      walkLive:{...server.walkLive},
      requests:structuredClone(server.requests),
      requestFacts:walkRequestFacts(structuredClone(server.requests)),
    };
  } finally {
    try {
      for (const item of instances) await item.context.close();
    } finally {
      await server.stop();
    }
  }
}
