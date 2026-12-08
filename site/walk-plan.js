import {clock} from '../schedule/program.js';
import {arrange} from '../schedule/itinerary.js';
import {arrangeWalk,describeWindow} from '../schedule/walk.js';
import {node,json} from './dom.js';

// 计划打开后才加载完整步行图（GET /api/walk）并订阅通路变更（/api/walk-live）。
// 只浏览活动介绍的首屏不会请求步行图，也不会加载本模块所在的计划分块。
export function createWalkSession(state) {
  let model = null;
  let disposed = false;
  let stream = null;
  let retryTimer = null;

  const evaluate = (rows,ids,stepFree) =>
    model ? arrangeWalk(rows,ids,stepFree,model) : arrange(rows,ids,stepFree);
  state.setItineraryEvaluator(evaluate);

  function nodeName(id) {
    return model?.graph?.nodes?.find(item => item.id === id)?.name ?? id;
  }

  function directionText(dir) {
    return dir.split('->').map(nodeName).join(' → ');
  }

  function upsertCondition(conditions,arrangement) {
    return [...conditions.filter(item => item.edgeId !== arrangement.edgeId),arrangement];
  }

  function connect(after) {
    if (disposed) return;
    stream = new EventSource('/api/walk-live?after=' + encodeURIComponent(after));
    stream.addEventListener('snapshot',event => {
      try {
        const snapshot = JSON.parse(event.data);
        if (disposed) return;
        model = snapshot;
        state.notify('walk');
      } catch {
        // 忽略无法解析的补发帧，下一次快照或重连会纠正。
      }
    });
    stream.addEventListener('change',event => {
      try {
        const change = JSON.parse(event.data);
        if (disposed || !model || !change?.arrangement) return;
        model = {...model,version:change.version,
          conditions:upsertCondition(model.conditions,change.arrangement)};
        state.notify('walk');
      } catch {
        // 单帧异常不影响已渲染计划。
      }
    });
    // EventSource 会按 Last-Event-ID 自动重连，服务端从保留历史补发。
    stream.onerror = () => {};
  }

  async function load() {
    try {
      const snapshot = await json('/api/walk');
      if (disposed) return;
      model = snapshot;
      state.notify('walk');
      connect(snapshot.version);
    } catch {
      if (disposed) return;
      retryTimer = setTimeout(load,1200);
    }
  }
  void load();

  function routeTitle(route) {
    return route.edges.map(edge => edge.name).join(' → ') || '同一场馆';
  }

  function renderRoute(route,role,segment) {
    const li = node('li','',{
      class:'walk-route walk-route-' + role,
      'data-walk-route':role,
      'data-route-key':route.key,
      'data-arrival':route.arrivalAt ?? '',
      'data-walk':String(route.walkMinutes),
      'data-wait':String(route.waitMinutes),
      'data-depart-by':route.departBy ?? '',
      'data-timing':route.timing,
    });
    li.append(node('strong',(role === 'recommended' ? '推荐实际路线 · ' : '原常用路线 · ') + routeTitle(route)));
    const doors = route.edges.flatMap(edge => edge.doors ?? []);
    if (doors.length) li.append(node('span','入口走向：' + doors.join(' → '),{class:'walk-doors'}));
    if (!route.reachable) {
      li.append(node('span','该路线在当前时段不可通行。',{class:'walk-route-note'}));
      return li;
    }
    const stepFreeRoute = route.edges.every(edge => edge.stepFree !== false);
    const facts = ['步行 ' + route.walkMinutes + ' 分钟' + (stepFreeRoute ? '（无台阶）' : '（含台阶）')];
    if (route.waitMinutes > 0) facts.push('需按有效时段等待 ' + route.waitMinutes + ' 分钟');
    facts.push('预计 ' + clock(route.arrivalAt) + ' 抵达');
    li.append(node('span',facts.join(' · '),{class:'walk-route-facts'}));
    if (Number.isInteger(route.departBy)) {
      const lateDeparture = route.departBy < segment.readyAt;
      li.append(node('span','最迟出发 ' + clock(route.departBy) +
        (lateDeparture ? '（已早于上一场实际结束 ' + clock(segment.readyAt) + '，无法赶上）' : '（按 ' + clock(segment.deadline) + ' 开场倒推）'),
        {class:'walk-deadline' + (lateDeparture ? ' is-late' : '')}));
    }
    if (role === 'usual' && segment.verdict === 'ok' && route.arrivalAt > segment.deadline) {
      li.append(node('span','原路即使等待开放，预计抵达也晚于开场。',{class:'walk-route-note'}));
    }
    return li;
  }

  function verdictCopy(segment) {
    const rec = segment.recommended;
    if (segment.verdict === 'overlap') {
      return '上一场实际结束晚于下一场开场，两场时间重叠，请先调整场次选择。';
    }
    if (segment.verdict === 'none' || !rec) {
      return '当前通路安排下，两场场馆之间没有可达的步行路线（含无台阶筛选），请调整计划或联系场务。';
    }
    if (segment.verdict === 'late') {
      return '最快可走路线也需步行 ' + rec.walkMinutes + ' 分钟，预计 ' + clock(rec.arrivalAt) +
        ' 抵达，晚于 ' + clock(segment.deadline) + ' 开场；两场间隔仅 ' + segment.gap +
        ' 分钟，直接步行时间不足。';
    }
    if (segment.verdict === 'wait') {
      const window = rec.windows[0];
      const windowText = window ? describeWindow(window,model.graph) + (window.reason ? '（' + window.reason + '）' : '') : '通道时段限制';
      return '原通道依据 ' + windowText + '；等待解除后仍来得及；预计 ' + clock(rec.arrivalAt) +
        ' 抵达，比开场早 ' + segment.slack + ' 分钟。';
    }
    if (segment.rerouted && segment.usual && segment.usual.key !== rec.key) {
      const blocked = segment.usual.windows[0] ?? segment.evidence[0];
      const windowNote = blocked
        ? '原路通道依据有效时段 ' + clock(blocked.start) + '–' + clock(blocked.end) + ' ' +
          (blocked.mode === 'closed' ? '暂停通行' : '只出不进') +
          (blocked.dir ? '（仅 ' + blocked.dir.split('->').map(nodeName).join(' → ') + '）' : '') + '；'
        : '';
      const compare = segment.usual.reachable
        ? '原路需等待开放，预计 ' + clock(segment.usual.arrivalAt) + ' 抵达；'
        : '原路当前不可行；';
      return windowNote + compare + '绕远路线 ' + routeTitle(rec) + ' 可立即出发，步行 ' + rec.walkMinutes +
        ' 分钟，预计 ' + clock(rec.arrivalAt) + ' 抵达。按实际抵达时间比较，改线更早，仍能赶上 ' +
        clock(segment.deadline) + ' 开场。';
    }
    return '走 ' + routeTitle(rec) + '，步行 ' + rec.walkMinutes + ' 分钟' +
      (rec.waitMinutes ? '，含等待 ' + rec.waitMinutes + ' 分钟' : '') +
      '，预计 ' + clock(rec.arrivalAt) + ' 抵达，可赶上 ' + clock(segment.deadline) + ' 开场。';
  }

  function renderSegment(segment) {
    const article = node('article','',{
      class:'walk-segment',
      'data-walk-segment':segment.beforeId + '->' + segment.afterId,
      'data-before':segment.beforeId,
      'data-after':segment.afterId,
      'data-verdict':segment.verdict,
      'data-rerouted':String(segment.rerouted === true),
      'data-route-key':segment.recommended?.key ?? '',
    });
    article.append(node('h3',clock(segment.readyAt) + ' ' + segment.fromName + '  →  ' +
      clock(segment.deadline) + ' ' + segment.toName));
    article.append(node('p',verdictCopy(segment),{class:'walk-verdict'}));
    const routes = node('ol','',{class:'walk-routes'});
    for (const route of segment.candidates ?? []) {
      const role = segment.recommended && route.key === segment.recommended.key ? 'recommended' : 'usual';
      routes.append(renderRoute(route,role,segment));
    }
    article.append(routes);
    if (segment.evidence?.length) {
      const chips = node('ul','',{class:'walk-windows','aria-label':'路线提示所依据的通路有效时段'});
      for (const item of segment.evidence) {
        chips.append(node('li',describeWindow(item,model.graph) + (item.reason ? ' · ' + item.reason : ''),{
          class:'walk-window',
          'data-walk-window':'',
          'data-edge':item.edgeId,
          'data-mode':item.mode,
          'data-dir':item.dir ?? '',
          'data-start':String(item.start),
          'data-end':String(item.end),
        }));
      }
      article.append(chips);
    }
    return article;
  }

  function render(box,view) {
    box.replaceChildren();
    if (!model) {
      box.dataset.walkVersion = 'loading';
      box.append(node('p','正在读取场馆步行图与通路时段…',{class:'walk-loading',role:'status'}));
      return;
    }
    box.dataset.walkVersion = String(model.version);
    const segments = view.segments ?? [];
    if (!segments.length) {
      box.append(node('p','加入两场及以上场次后，这里会给出两场之间实际可走的入口、路线和最迟出发时刻。',
        {class:'walk-empty'}));
      return;
    }
    for (const segment of segments) box.append(renderSegment(segment));
  }

  return {
    render,
    dispose() {
      disposed = true;
      if (retryTimer) clearTimeout(retryTimer);
      stream?.close();
      state.setItineraryEvaluator(null);
    },
  };
}
