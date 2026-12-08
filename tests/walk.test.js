import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {build} from '../release/bundle.js';
import {startVenue} from '../schedule/http.js';
import {createWalkGraph,planSegment,arrangeWalk,shortestPath} from '../schedule/walk.js';
import {createWalkBoard} from '../schedule/walk-board.js';
import {makeProgram} from '../schedule/program.js';

let folder,builtDir;
before(async () => {
  folder = await mkdtemp(path.join(os.tmpdir(),'festival-walk-test-'));
  builtDir = path.join(folder,'split');
  await build(builtDir);
});
after(() => rm(folder,{recursive:true,force:true}));

function request(url,{method='GET',headers={},body}={}) {
  return new Promise((resolve,reject) => {
    const req = http.request(url,{method,headers},res => {
      const parts=[];
      res.on('data',part => parts.push(part));
      res.on('end',() => resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(parts)}));
    });
    req.on('error',reject);
    req.end(body);
  });
}

function post(server,route,value) {
  return request(server.url+route,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(value)});
}

async function walkFeed(server,afterVersion) {
  const response = await fetch(server.url+'/api/walk-live?after='+afterVersion);
  assert.equal(response.status,200);
  assert.match(response.headers.get('content-type'),/text\/event-stream/);
  const reader = response.body.getReader();
  let buffer='';
  const decoder = new TextDecoder();
  return {
    async find(event) {
      for (;;) {
        const end = buffer.indexOf('\n\n');
        if (end !== -1) {
          const part = buffer.slice(0,end);
          buffer = buffer.slice(end+2);
          if (part.includes('event: '+event+'\n')) {
            const id = Number(part.split('\n').find(line=>line.startsWith('id: ')).slice(4));
            const value = JSON.parse(part.split('\n').find(line=>line.startsWith('data: ')).slice(6));
            return {id,value};
          }
        } else {
          const {value,done} = await reader.read();
          if (done) throw new Error('walk stream closed');
          buffer += decoder.decode(value,{stream:true});
        }
      }
    },
    close:() => reader.cancel(),
  };
}

const pairQuery = (conditions,overrides={}) => planSegment(
  {graph:createWalkGraph(),conditions},
  {from:'hall',to:'gallery',readyAt:550,deadline:570,...overrides});

test('walk graph has bounded venues, entrance labels and a shortest original route',()=>{
  const graph = createWalkGraph();
  assert.equal(graph.day,'2026-11-22');
  assert.equal(graph.nodes.length,4);
  assert.equal(graph.edges.length,6);
  assert.ok(graph.edges.every(edge => edge.doors.length === 2 && edge.minutes > 0));
  const direct = shortestPath(graph,{from:'hall',to:'gallery'});
  assert.deepEqual(direct.map(edge=>edge.id),['ch-main']);
  const stepFree = shortestPath(graph,{from:'hall',to:'loft',stepFree:true});
  assert.equal(stepFree,null,'无台阶筛选下二楼不可达');
  assert.deepEqual(shortestPath(graph,{from:'court',to:'gallery'}).map(e=>e.id),['ch-court-gallery']);
});

test('normal transfer recommends the direct corridor with entrance and deadline',()=>{
  const segment = pairQuery([]);
  assert.equal(segment.verdict,'ok');
  assert.equal(segment.possible,true);
  assert.equal(segment.rerouted,false);
  assert.equal(segment.recommended.key,'ch-main');
  assert.equal(segment.recommended.arrivalAt,564);
  assert.equal(segment.recommended.walkMinutes,14);
  assert.equal(segment.recommended.departBy,556);
  assert.equal(segment.recommended.waitMinutes,0);
  assert.deepEqual(segment.recommended.edges[0].doors,['竞赛大厅正门','交流展厅正门']);
  assert.equal(segment.slack,6);
});

test('temporary closure compares immediate detour against waiting original by arrival',()=>{
  const board = createWalkBoard(createWalkGraph());
  board.apply({version:1,edgeId:'ch-main',mode:'closed',start:545,end:575,reason:'中央连廊维护'});
  const segment = pairQuery(board.snapshot().conditions);
  assert.equal(segment.verdict,'ok');
  assert.equal(segment.rerouted,true);
  assert.equal(segment.recommended.key,'ch-court-hall+ch-court-gallery');
  assert.equal(segment.recommended.walkMinutes,18);
  assert.equal(segment.recommended.arrivalAt,568,'绕远立即出发 09:28 抵达');
  assert.equal(segment.recommended.departBy,552);
  assert.equal(segment.usual.key,'ch-main');
  assert.equal(segment.usual.timing,'wait');
  assert.equal(segment.usual.waitMinutes,25);
  assert.equal(segment.usual.arrivalAt,589,'原路等 09:35 开放后 09:49 才到');
  assert.ok(segment.recommended.arrivalAt < segment.usual.arrivalAt);
  assert.equal(segment.evidence[0].edgeId,'ch-main');
  assert.equal(segment.evidence[0].mode,'closed');
  assert.deepEqual([segment.evidence[0].start,segment.evidence[0].end],[545,575]);
});

test('exit-only channel blocks only the prohibited direction and keeps the detour',()=>{
  const board = createWalkBoard(createWalkGraph());
  board.apply({version:1,edgeId:'ch-main',mode:'exit-only',dir:'gallery->hall',start:545,end:575,reason:'只出不进'});
  const segment = pairQuery(board.snapshot().conditions);
  assert.equal(segment.verdict,'ok');
  assert.equal(segment.rerouted,true);
  assert.equal(segment.recommended.key,'ch-court-hall+ch-court-gallery');
  assert.equal(segment.evidence[0].mode,'exit-only');
  assert.equal(segment.evidence[0].dir,'gallery->hall');
  // 允许方向（展厅→大厅）不受影响，顺向查询仍走中央连廊。
  const favorable = planSegment({graph:createWalkGraph(),conditions:board.snapshot().conditions},
    {from:'gallery',to:'hall',readyAt:550,deadline:570});
  assert.equal(favorable.recommended.key,'ch-main');
  assert.equal(favorable.recommended.arrivalAt,564);
});

test('engine separates wait-still-in-time, exact boundary, insufficient walk and no route',()=>{
  const tiny = {day:'d',nodes:[{id:'a',name:'A厅',stepFree:true},{id:'b',name:'B厅',stepFree:true}],
    edges:[{id:'e1',name:'甲通道',a:'a',b:'b',minutes:10,stepFree:true,doors:['A门','B门'],
      windows:[{start:0,end:1440,mode:'open'}]}]};
  const closed = (start,end) => {
    const board = createWalkBoard(tiny);
    board.apply({version:1,edgeId:'e1',mode:'closed',start,end,reason:'临时'});
    return board.snapshot().conditions;
  };
  const wait = planSegment({graph:tiny,conditions:closed(100,105)},{from:'a',to:'b',readyAt:100,deadline:115});
  assert.equal(wait.verdict,'wait');
  assert.equal(wait.possible,true);
  assert.equal(wait.recommended.arrivalAt,115);
  assert.equal(wait.recommended.waitMinutes,5);
  const late = planSegment({graph:tiny,conditions:closed(100,106)},{from:'a',to:'b',readyAt:100,deadline:115});
  assert.equal(late.verdict,'late');
  assert.equal(late.possible,false);
  assert.equal(late.recommended.arrivalAt,116);
  const none = planSegment({graph:tiny,conditions:closed(0,1440)},{from:'a',to:'b',readyAt:100,deadline:200});
  assert.equal(none.verdict,'none');
  assert.equal(none.possible,false);
  assert.equal(none.recommended,null);
  const tight = pairQuery([],{deadline:555});
  assert.equal(tight.verdict,'late');
  assert.equal(tight.recommended.walkMinutes,14);
  assert.equal(tight.recommended.arrivalAt,564);
});

test('实操演示到交流展：更长无台阶替代按实际结束/开场区分赶上与赶不上',()=>{
  const rows = makeProgram();
  const tools = rows.find(row=>row.id==='tools');      // 抽纱工具演示 · 演示庭院 630–666
  const patterns = rows.find(row=>row.id==='patterns'); // 传统纹样分享 · 交流展厅 685–730
  assert.equal(tools.stage,'court');
  assert.equal(tools.end,666);
  assert.equal(patterns.stage,'gallery');
  assert.equal(patterns.start,685);

  const baseline = arrangeWalk(rows,['tools','patterns'],false,{graph:createWalkGraph(),conditions:[]});
  assert.equal(baseline.possible,true);
  assert.equal(baseline.segments[0].recommended.key,'ch-court-gallery');
  assert.equal(baseline.segments[0].recommended.arrivalAt,676,'11:16 抵达，早于 11:25 开场');
  assert.equal(baseline.segments[0].recommended.departBy,675);

  // 南环廊在衔接时段封闭；仅走无台阶时，替代路线 court→hall→gallery 为 8+14=22 分钟，
  // 666+22=688 晚于 685，必须判为赶不上（而不是笼统提示绕行）。
  const missBoard = createWalkBoard(createWalkGraph());
  missBoard.apply({version:1,edgeId:'ch-court-gallery',mode:'closed',start:660,end:700,reason:'南环廊维护'});
  const miss = arrangeWalk(rows,['tools','patterns'],true,missBoard.snapshot());
  assert.equal(miss.possible,false);
  assert.equal(miss.segments[0].verdict,'late');
  assert.equal(miss.failures[0].code,'travel');
  assert.equal(miss.failures[0].required,22);
  assert.equal(miss.segments[0].recommended.key,'ch-court-hall+ch-main');

  // 同一通道若在 670 就解除：等待后走原路 670+10=680，仍来得及，判为 wait。
  const waitBoard = createWalkBoard(createWalkGraph());
  waitBoard.apply({version:1,edgeId:'ch-court-gallery',mode:'closed',start:660,end:670,reason:'短时管制'});
  const wait = arrangeWalk(rows,['tools','patterns'],true,waitBoard.snapshot());
  assert.equal(wait.possible,true);
  assert.equal(wait.segments[0].verdict,'wait');
  assert.equal(wait.segments[0].recommended.key,'ch-court-gallery');
  assert.equal(wait.segments[0].recommended.arrivalAt,680);
  assert.equal(wait.segments[0].recommended.waitMinutes,4);
});

test('arrangeWalk preserves choices, maps segment verdicts and keeps stairs/cancelled codes',()=>{
  const rows = makeProgram();
  const walk = {graph:createWalkGraph(),conditions:[]};
  const ok = arrangeWalk(rows,['curator','opening','opening'],false,walk);
  assert.deepEqual(ok.selected,['curator','opening']);
  assert.deepEqual(ok.ordered.map(row=>row.id),['opening','curator']);
  assert.equal(ok.possible,true);
  assert.equal(ok.segments[0].verdict,'ok');
  const moved = rows.map(row => row.id==='curator' ? {...row,start:555,end:582} : row);
  const late = arrangeWalk(moved,['opening','curator'],false,walk);
  assert.equal(late.possible,false);
  assert.deepEqual(late.failures.map(item=>item.code),['travel']);
  assert.equal(late.failures[0].gap,5);
  assert.equal(late.failures[0].required,14);
  const board = createWalkBoard(createWalkGraph());
  board.apply({version:1,edgeId:'ch-main',mode:'closed',start:545,end:575,reason:'绕行'});
  const rerouted = arrangeWalk(rows,['opening','curator'],false,board.snapshot());
  assert.equal(rerouted.possible,true,'绕行路线 18 分钟仍赶得上原时刻');
  const tightRows = rows.map(row => row.id==='curator' ? {...row,start:566,end:608} : row);
  const miss = arrangeWalk(tightRows,['opening','curator'],false,board.snapshot());
  assert.equal(miss.possible,false);
  assert.equal(miss.failures[0].code,'travel');
  assert.equal(miss.failures[0].required,18);
  const sf = arrangeWalk(rows,['workshop'],true,walk);
  assert.deepEqual(sf.failures.map(item=>item.code),['stairs']);
  const cancelled = arrangeWalk(rows.map(row=>row.id==='curator'?{...row,state:'cancelled'}:row),
    ['opening','curator'],false,walk);
  assert.deepEqual(cancelled.failures.map(item=>item.code),['cancelled']);
  assert.throws(()=>arrangeWalk(rows,[5]),/选择/);
});

test('walk board enforces version, fields, windows and directional endpoints',()=>{
  const board = createWalkBoard(createWalkGraph());
  assert.throws(()=>board.apply({version:0,edgeId:'ch-main',mode:'closed',start:1,end:2,reason:'x'}),{status:409});
  assert.throws(()=>board.apply({version:1,edgeId:'nope',mode:'closed',start:1,end:2,reason:'x'}),{status:404});
  assert.throws(()=>board.apply({version:1,edgeId:'ch-main',mode:'closed',start:10,end:10,reason:'x'}),/生效时段/);
  assert.throws(()=>board.apply({version:1,edgeId:'ch-main',mode:'exit-only',start:1,end:2,reason:'x'}),/方向/);
  assert.throws(()=>board.apply({version:1,edgeId:'ch-main',mode:'exit-only',dir:'hall->court',start:1,end:2,reason:'x'}),{status:422});
  assert.throws(()=>board.apply({version:1,edgeId:'ch-main',mode:'closed',start:1,end:2,reason:' '}),/缘由/);
  const event = board.apply({version:1,edgeId:'ch-main',mode:'closed',start:545,end:575,reason:'维护'});
  assert.equal(event.version,2);
  assert.equal(event.arrangement.edgeId,'ch-main');
  assert.equal(board.snapshot().version,2);
  assert.equal(board.updateFrom(1).events[0].version,2);
  assert.equal(board.updateFrom(2).events.length,0);
});

test('HTTP walk API, independent live stream and schedule separation',async()=>{
  const server = await startVenue(builtDir);
  try {
    const graph = await request(server.url+'/api/walk');
    assert.equal(graph.status,200);
    const snapshot = JSON.parse(graph.body);
    assert.equal(snapshot.schema,'walk/1');
    assert.equal(snapshot.version,1);
    assert.equal(snapshot.graph.edges.length,6);
    assert.equal(snapshot.conditions.length,0);
    assert.equal(graph.headers['cache-control'],'no-store');

    const feed = await walkFeed(server,1);
    const published = await post(server,'/api/walk-change',
      {version:1,edgeId:'ch-main',mode:'exit-only',dir:'gallery->hall',start:545,end:575,reason:'单向管制'});
    assert.equal(published.status,200);
    const event = JSON.parse(published.body);
    assert.equal(event.version,2);
    const live = await feed.find('change');
    assert.equal(live.id,2);
    assert.deepEqual(live.value,event);
    await feed.close();

    const after = JSON.parse((await request(server.url+'/api/walk')).body);
    assert.equal(after.conditions[0].mode,'exit-only');
    assert.equal(after.conditions[0].dir,'gallery->hall');

    assert.equal((await post(server,'/api/walk-change',
      {version:2,edgeId:'ch-main',mode:'closed',start:545,end:575,reason:'改封闭'})).status,200);
    assert.equal((await post(server,'/api/walk-change',
      {version:99,edgeId:'ch-main',mode:'closed',start:1,end:2,reason:'旧版本'})).status,409);
    assert.equal((await post(server,'/api/walk-change',
      {version:3,edgeId:'ch-main',mode:'closed',start:9,end:9,reason:'坏时段'})).status,400);
    const program = JSON.parse((await request(server.url+'/api/program')).body);
    assert.equal(program.version,1,'通路安排不得推进赛程版本');
    assert.equal(server.live.changes,0,'赛程实时通道没有收到通路事件');
  } finally {
    await server.stop();
  }
});

test('calendar export follows effective walk plan and never serializes path changes',async()=>{
  const server = await startVenue(builtDir);
  try {
    const appointment = {version:1,ids:['opening','curator'],stepFree:false};
    const baseline = await post(server,'/api/calendar',appointment);
    assert.equal(baseline.status,200);
    assert.equal((baseline.body.toString().match(/BEGIN:VEVENT/g)||[]).length,2);

    // 中央连廊封闭但庭院环线仍赶得上：导出依旧成功，且 ICS 只有场次。
    const detour = await post(server,'/api/walk-change',
      {version:1,edgeId:'ch-main',mode:'closed',start:545,end:575,reason:'绕行'});
    assert.equal(detour.status,200);
    const rerouted = await post(server,'/api/calendar',appointment);
    assert.equal(rerouted.status,200);
    const ics = rerouted.body.toString();
    assert.equal((ics.match(/BEGIN:VEVENT/g)||[]).length,2);
    assert.ok(!ics.includes('ch-main') && !ics.includes('中央连廊') && !ics.includes('通路'));
    assert.match(ics,/SEQUENCE:1/);

    // 三条无台阶衔接通道全天不可达：有效计划不可导出。
    let version = 2;
    for (const edgeId of ['ch-main','ch-court-hall','ch-court-gallery']) {
      const response = await post(server,'/api/walk-change',
        {version,edgeId,mode:'closed',start:0,end:1440,reason:'全天管控'});
      assert.equal(response.status,200,edgeId);
      version += 1;
    }
    const blocked = await post(server,'/api/calendar',appointment);
    assert.equal(blocked.status,422);
    assert.match(JSON.parse(blocked.body).error,/步行通路/);
  } finally {
    await server.stop();
  }
});
