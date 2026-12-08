import {ScheduleError} from './board.js';
import {findEdge} from './walk.js';

// 场务发出的“通路安排”独立于赛程板：它只改变步行通道的生效条件，
// 绝不修改场次时刻、状态或赛程版本，也不会被表示成场次改期。
export function createWalkBoard(graph,historySize=24) {
  if (!Number.isInteger(historySize) || historySize < 1 || historySize > 128) {
    throw new Error('通路历史容量无效');
  }
  let version = 1;
  const conditions = new Map();
  const history = [];
  const listeners = new Set();

  const cloneCondition = item => structuredClone(item);
  const snapshot = () => ({
    schema:'walk/1',
    day:graph.day,
    revision:graph.revision,
    version,
    graph:structuredClone(graph),
    conditions:[...conditions.values()].map(cloneCondition),
  });

  function validate(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        !Number.isInteger(input.version)) {
      throw new ScheduleError(400,'需要当前通路版本');
    }
    if (input.version !== version) throw new ScheduleError(409,'通路安排已更新，请加载新版本');
    const keys = new Set(['version','edgeId','mode','dir','start','end','reason']);
    if (Object.keys(input).some(key => !keys.has(key))) throw new ScheduleError(400,'通路安排字段不受支持');
    const edge = findEdge(graph,input.edgeId);
    if (!edge) throw new ScheduleError(404,'步行通道不存在');
    if (!['open','closed','exit-only'].includes(input.mode)) {
      throw new ScheduleError(400,'通路状态无效');
    }
    if (!Number.isInteger(input.start) || !Number.isInteger(input.end) ||
        input.start < 0 || input.end > 1440 || input.end <= input.start) {
      throw new ScheduleError(400,'生效时段无效');
    }
    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    if (!reason || reason.length > 140) throw new ScheduleError(400,'请填写通路安排缘由');
    let dir = null;
    if (input.mode === 'exit-only') {
      if (typeof input.dir !== 'string' || !/^[a-z]+->[a-z]+$/.test(input.dir)) {
        throw new ScheduleError(400,'只出不进需要指明允许方向');
      }
      const [from,to] = input.dir.split('->');
      if (!((from === edge.a && to === edge.b) || (from === edge.b && to === edge.a))) {
        throw new ScheduleError(422,'单向方向与通道端点不符');
      }
      dir = input.dir;
    }
    return {edgeId:edge.id,mode:input.mode,start:input.start,end:input.end,reason,dir};
  }

  function apply(input) {
    const arrangement = validate(input);
    conditions.set(arrangement.edgeId,arrangement);
    const event = {version:++version,arrangement:structuredClone(arrangement)};
    history.push(event);
    while (history.length > historySize) history.shift();
    for (const listener of listeners) {
      try {
        listener(structuredClone(event));
      } catch {
        listeners.delete(listener);
      }
    }
    return structuredClone(event);
  }

  function updateFrom(after) {
    if (!Number.isInteger(after) || after < 1 || after > version ||
        (after < version && !history.some(event => event.version === after + 1))) {
      return {snapshot:snapshot(),events:[]};
    }
    return {snapshot:null,events:structuredClone(history.filter(event => event.version > after))};
  }

  return {
    snapshot,apply,updateFrom,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
