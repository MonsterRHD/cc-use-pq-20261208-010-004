import {day,clock,findStage} from './program.js';

// 本地合成场馆的步行通路图。节点与赛程场馆使用同一套 stage id，
// 边是带步行时长、无台阶标记和生效时段的通道。
// 时间一律为活动当日的分钟数（0..1440，1440 表示当日结束边界）。

const allDayOpen = Object.freeze([{start:0,end:1440,mode:'open'}]);

export function createWalkGraph() {
  return {
    day,
    revision:'walk-graph-pq-20261208-010',
    nodes:[
      {id:'hall',name:'竞赛大厅',stepFree:true},
      {id:'court',name:'演示庭院',stepFree:true},
      {id:'gallery',name:'交流展厅',stepFree:true},
      {id:'loft',name:'二楼研习区',stepFree:false},
    ],
    edges:[
      {id:'ch-main',name:'中央连廊',a:'hall',b:'gallery',minutes:14,stepFree:true,
        doors:['竞赛大厅正门','交流展厅正门'],windows:allDayOpen},
      {id:'ch-court-hall',name:'庭院西甬道',a:'hall',b:'court',minutes:8,stepFree:true,
        doors:['竞赛大厅西门','演示庭院东门'],windows:allDayOpen},
      {id:'ch-court-gallery',name:'南环廊',a:'court',b:'gallery',minutes:10,stepFree:true,
        doors:['演示庭院西门','交流展厅南门'],windows:allDayOpen},
      {id:'ch-loft-hall',name:'大厅楼梯',a:'hall',b:'loft',minutes:13,stepFree:false,
        doors:['竞赛大厅楼梯口','二楼研习区门口'],windows:allDayOpen},
      {id:'ch-loft-court',name:'庭院连桥',a:'court',b:'loft',minutes:7,stepFree:false,
        doors:['演示庭院北侧桥口','二楼研习区门口'],windows:allDayOpen},
      {id:'ch-loft-gallery',name:'展厅楼梯',a:'gallery',b:'loft',minutes:9,stepFree:false,
        doors:['交流展厅侧楼梯','二楼研习区门口'],windows:allDayOpen},
    ].map(edge => ({...edge,windows:edge.windows.map(window => ({...window}))})),
  };
}

export function findNode(graph,id) {
  return graph.nodes.find(node => node.id === id);
}

export function findEdge(graph,id) {
  return graph.edges.find(edge => edge.id === id);
}

export function conditionOf(conditions,edgeId) {
  return (conditions ?? []).find(item => item.edgeId === edgeId) ?? null;
}

// 某个方向在时段窗口内是否允许通行。exit-only 的 dir 是“允许的方向”。
export function windowAllows(window,edge,from,to) {
  if (!window || window.mode === 'closed') return false;
  if (window.mode === 'exit-only') {
    const [allowedFrom,allowedTo] = String(window.dir ?? '').split('->');
    return allowedFrom === from && allowedTo === to &&
      ((from === edge.a && to === edge.b) || (from === edge.b && to === edge.a));
  }
  return window.mode === 'open';
}

function restrictiveIntervals(edge,condition,from,to) {
  const intervals = [...(edge.windows ?? [])];
  if (condition) intervals.push(condition);
  return intervals
    .filter(window => !windowAllows(window,edge,from,to))
    .map(window => ({start:window.start,end:window.end,mode:window.mode,dir:window.dir ?? null,
      reason:condition === window ? condition.reason : ''}))
    .sort((a,b) => a.start - b.start);
}

// 从 readyAt 时刻到达通道一端后，最早可以进入该通道的时刻。
// 遍历区间冲突扫描：若当前时刻出发会落入/穿过限制时段，就跳到限制结束。
export function earliestTraversal(edge,condition,from,to,readyAt) {
  const duration = edge.minutes;
  let start = Math.max(0,Math.round(readyAt));
  if (!Number.isFinite(start) || start > 1439) return null;
  const blocked = restrictiveIntervals(edge,condition,from,to);
  for (let guard = 0; guard < 12; guard++) {
    const hit = blocked.find(window => start < window.end && start + duration > window.start);
    if (!hit) return start + duration <= 1440 ? start : null;
    if (start + duration <= hit.start) return start;
    start = Math.max(start,hit.end);
    if (start + duration > 1440) return null;
  }
  return null;
}

function adjacency(graph,stepFree) {
  const allowedNode = id => !stepFree || findNode(graph,id)?.stepFree !== false;
  const map = new Map(graph.nodes.map(node => [node.id,[]]));
  for (const edge of graph.edges) {
    if (stepFree && (edge.stepFree === false || !allowedNode(edge.a) || !allowedNode(edge.b))) continue;
    map.get(edge.a).push({edge,to:edge.b});
    map.get(edge.b).push({edge,to:edge.a});
  }
  return map;
}

// 忽略通行条件时的最短步行路径（观众熟悉的“原路”）。
export function shortestPath(graph,{from,to,stepFree=false}={}) {
  if (!findNode(graph,from) || !findNode(graph,to)) throw new Error('步行场馆节点未知');
  if (from === to) return [];
  const adj = adjacency(graph,stepFree);
  const dist = new Map([[from,0]]);
  const previous = new Map();
  const pending = new Set(graph.nodes.map(node => node.id));
  while (pending.size) {
    let current = null;
    for (const id of pending) if (current === null || (dist.get(id) ?? Infinity) < (dist.get(current) ?? Infinity)) current = id;
    if (current === null || dist.get(current) === undefined) break;
    pending.delete(current);
    if (current === to) break;
    for (const {edge,to:next} of adj.get(current) ?? []) {
      const candidate = dist.get(current) + edge.minutes;
      if (candidate < (dist.get(next) ?? Infinity)) {
        dist.set(next,candidate);
        previous.set(next,{from:current,edge});
      }
    }
  }
  if (!previous.has(to)) return null;
  const edges = [];
  let cursor = to;
  while (cursor !== from) {
    const step = previous.get(cursor);
    if (!step) return null;
    edges.unshift(step.edge);
    cursor = step.from;
  }
  return edges;
}

function routeView(graph,conditions,edgeList,{from,to,readyAt,deadline}) {
  const edgeIds = edgeList.map(edge => edge.id);
  let cursor = readyAt;
  let walkMinutes = 0;
  let waitMinutes = 0;
  let firstStart = null;
  const used = [];
  const evidence = [];
  for (const edge of edgeList) {
    const condition = conditionOf(conditions,edge.id);
    // 路径方向由相邻端点推断：第一条边以 from 为起点，之后以前一条边的到达端为准。
    const u = used.length === 0 ? from : used[used.length-1].to;
    const v = edge.a === u ? edge.b : edge.a;
    if (v !== edge.b && v !== edge.a) return null;
    const start = earliestTraversal(edge,condition,u,v,cursor);
    if (start === null) return {reachable:false,key:edgeIds.join('+'),edgeIds,edges:describeEdges(graph,edgeList),
      walkMinutes,waitMinutes,departAt:readyAt,enterAt:null,arrivalAt:null,departBy:deadline-walkMinutes,timing:'blocked',windows:evidence};
    if (firstStart === null) firstStart = start;
    waitMinutes += Math.max(0,start - cursor);
    walkMinutes += edge.minutes;
    cursor = start + edge.minutes;
    used.push({to:v});
    if (condition && condition.mode !== 'open') {
      evidence.push({edgeId:edge.id,name:edge.name,mode:condition.mode,dir:condition.dir ?? null,
        start:condition.start,end:condition.end,reason:condition.reason ?? ''});
    }
  }
  return {
    reachable:true,key:edgeIds.join('+') || 'same-place',edgeIds,
    edges:describeEdges(graph,edgeList),
    walkMinutes,waitMinutes,
    departAt:readyAt,enterAt:firstStart ?? readyAt,
    arrivalAt:cursor,
    departBy:deadline - walkMinutes,
    timing:waitMinutes > 0 ? 'wait' : 'now',
    windows:evidence,
  };
}

function describeEdges(graph,edgeList) {
  return edgeList.map(edge => ({
    id:edge.id,name:edge.name,minutes:edge.minutes,stepFree:edge.stepFree !== false,
    doors:[...(edge.doors ?? [])],
  }));
}

// 带生效时段的时间依赖最短路：允许在通道口等待，按实际抵达时刻比较路线。
export function earliestRoute(graph,conditions,{from,to,readyAt,deadline:queryDeadline=null,stepFree=false}={}) {
  if (!findNode(graph,from) || !findNode(graph,to)) throw new Error('步行场馆节点未知');
  if (!Number.isInteger(readyAt) || readyAt < 0 || readyAt > 1439) throw new Error('衔接起点时间无效');
  const deadline = Number.isInteger(queryDeadline) ? queryDeadline : 1440;
  if (from === to) {
    return {edges:[],view:routeView(graph,conditions,[],{from,to,readyAt,deadline})};
  }
  const adj = adjacency(graph,stepFree);
  const arrival = new Map([[from,readyAt]]);
  const previous = new Map();
  const queue = [{node:from,at:readyAt}];
  while (queue.length) {
    queue.sort((a,b) => a.at - b.at);
    const current = queue.shift();
    if (current.at !== arrival.get(current.node)) continue;
    if (current.node === to) break;
    for (const {edge,to:next} of adj.get(current.node) ?? []) {
      const condition = conditionOf(conditions,edge.id);
      const start = earliestTraversal(edge,condition,current.node,next,current.at);
      if (start === null) continue;
      const nextArrival = start + edge.minutes;
      if (nextArrival < (arrival.get(next) ?? Infinity)) {
        arrival.set(next,nextArrival);
        previous.set(next,{node:current.node,edge,start});
        queue.push({node:next,at:nextArrival});
      }
    }
  }
  if (!arrival.has(to)) return null;
  const edgeList = [];
  let cursor = to;
  while (cursor !== from) {
    const step = previous.get(cursor);
    if (!step) return null;
    edgeList.unshift(step.edge);
    cursor = step.node;
  }
  const view = routeView(graph,conditions,edgeList,{from,to,readyAt,deadline});
  return {edges:edgeList,view};
}

const verdictText = {
  ok:'可赶上',wait:'等待解除后仍来得及',late:'步行时间不足，赶不上',none:'无可达路径',overlap:'场次时间重叠',
};

export function describeVerdict(verdict) {
  return verdictText[verdict] ?? verdict;
}

// 计算两场之间的完整衔接判断。readyAt=上一场实际结束，deadline=下一场实际开场。
export function planSegment(walk,query) {
  const graph = walk?.graph ?? walk;
  const conditions = walk?.conditions ?? [];
  const {from,to,readyAt,deadline,stepFree=false} = query;
  if (!Number.isInteger(deadline) || deadline < 0 || deadline > 1440) throw new Error('衔接开场时间无效');
  const gap = deadline - readyAt;
  const base = {from,to,readyAt,deadline,gap,stepFree:Boolean(stepFree),
    fromName:findNode(graph,from)?.name ?? from,toName:findNode(graph,to)?.name ?? to};
  if (gap < 0) return {...base,verdict:'overlap',possible:false,recommended:null,usual:null,candidates:[]};

  const best = earliestRoute(graph,conditions,{from,to,readyAt,deadline,stepFree});
  const usualEdges = shortestPath(graph,{from,to,stepFree});
  const usual = usualEdges
    ? routeView(graph,conditions,usualEdges,{from,to,readyAt,deadline})
    : null;
  const recommended = best?.view ?? null;

  if (!recommended || !recommended.reachable) {
    return {...base,verdict:'none',possible:false,recommended:null,usual,candidates:usual?[usual]:[]};
  }
  const rerouted = !usual || usual.key !== recommended.key;
  let verdict;
  if (recommended.arrivalAt <= deadline) verdict = recommended.waitMinutes > 0 ? 'wait' : 'ok';
  else verdict = 'late';
  const candidates = [recommended];
  if (usual && usual.key !== recommended.key) candidates.push(usual);
  // 段级证据：推荐路线与原路线上的全部通路安排及其有效时段。
  const evidenceMap = new Map();
  for (const route of candidates) for (const item of route.windows) evidenceMap.set(item.edgeId + ':' + item.start,item);
  return {
    ...base,verdict,possible:verdict === 'ok' || verdict === 'wait',
    rerouted:rerouted && verdict !== 'late' ? true : rerouted,
    slack:deadline - recommended.arrivalAt,
    recommended,usual,candidates,
    evidence:[...evidenceMap.values()],
  };
}

// 与 itinerary.arrange 同构的计划编排，但每段衔接使用带时段的步行图。
export function arrangeWalk(rows,selected,stepFree=false,walk) {
  if (!Array.isArray(selected) || selected.some(id => typeof id !== 'string') || selected.length > 24) {
    throw new Error('选择场次无效');
  }
  const byId = new Map(rows.map(row => [row.id,row]));
  const chosen = [];
  const failures = [];
  for (const id of new Set(selected)) {
    const row = byId.get(id);
    if (!row || row.state === 'cancelled') failures.push({id,code:row ? 'cancelled' : 'missing'});
    else if (stepFree && !findStage(row.stage)?.stepFree) failures.push({id,code:'stairs'});
    else chosen.push(row);
  }
  const ordered = [...chosen].sort((a,b) => a.start - b.start || a.end - b.end || a.id.localeCompare(b.id));
  const segments = [];
  for (let i = 1; i < ordered.length; i++) {
    const before = ordered[i-1];
    const after = ordered[i];
    const segment = planSegment(walk,{
      from:before.stage,to:after.stage,readyAt:before.end,deadline:after.start,stepFree,
    });
    segment.beforeId = before.id;
    segment.afterId = after.id;
    segments.push(segment);
    if (segment.verdict === 'overlap') {
      failures.push({id:after.id,previous:before.id,code:'overlap',gap:segment.gap});
    } else if (segment.verdict === 'late') {
      failures.push({id:after.id,previous:before.id,code:'travel',gap:segment.gap,
        required:segment.recommended.walkMinutes,segment});
    } else if (segment.verdict === 'none') {
      failures.push({id:after.id,previous:before.id,code:'route-none',gap:segment.gap,segment});
    }
  }
  return {
    selected:[...new Set(selected)],stepFree:Boolean(stepFree),ordered,segments,
    failures,possible:failures.length === 0,
  };
}

export function describeWindow(window,graph=null) {
  const mode = window.mode === 'closed' ? '暂停通行'
    : window.mode === 'exit-only' ? '只出不进' : '正常开放';
  let direction = '';
  if (window.dir) {
    const names = window.dir.split('->').map(id => findNode(graph,id)?.name ?? nodeNameFallback(id));
    direction = '（仅允许 ' + names.join(' → ') + ' 方向）';
  }
  return clock(window.start) + '–' + clock(window.end) + ' ' + mode + direction;
}

function nodeNameFallback(id) {
  return {hall:'竞赛大厅',court:'演示庭院',gallery:'交流展厅',loft:'二楼研习区'}[id] ?? id;
}
