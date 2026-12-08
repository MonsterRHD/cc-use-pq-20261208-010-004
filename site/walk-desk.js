import {clock,parseClock} from '../schedule/program.js';
import {node,selector,labelled,post,json} from './dom.js';

// 场务本地入口的“通路安排”面板：提交的是步行通道条件（独立 /api/walk-change），
// 不经过 /api/change，因此不会改动任何场次时间或赛程版本。
export function mount(element,state) {
  let snapshot = null;
  let version = 1;
  let disposed = false;
  const status = node('p','',{id:'walk-result',role:'status'});
  const edge = selector('walk-edge',[['','选择通道']],'');
  const mode = selector('walk-mode',[
    ['closed','暂停通行'],['exit-only','只出不进'],['open','恢复正常开放'],
  ],'closed');
  const direction = selector('walk-dir',[],'');
  const start = node('input','',{id:'walk-start',type:'time',required:'required',value:'09:05'});
  const end = node('input','',{id:'walk-end',type:'time',required:'required',value:'09:35'});
  const reason = node('input','',{id:'walk-reason',maxlength:'140',required:'required',
    placeholder:'例如：中央连廊临时维护'});
  const submit = node('button','确认发布通路安排',{id:'walk-submit',type:'submit'});
  const form = node('form','',{id:'walk-form'});
  form.append(
    node('p','通路安排只影响观众的步行衔接提示与路线，不会把场次改期。',{class:'walk-desk-note'}),
    labelled('通道',edge),
    labelled('通行条件',mode),
    labelled('只出不进的允许方向',direction),
    labelled('生效开始',start),
    labelled('生效结束',end),
    labelled('安排缘由',reason),
    submit,
    status,
  );
  const presets = node('div','',{class:'walk-presets'});
  const detourPreset = node('button','填入合成情形：临时绕行（封闭中央连廊 09:05–09:35）',
    {id:'walk-preset-detour',type:'button'});
  const onewayPreset = node('button','填入合成情形：某方向不通（中央连廊仅许展厅→大厅）',
    {id:'walk-preset-oneway',type:'button'});
  presets.append(detourPreset,onewayPreset);
  element.replaceChildren(node('h2','场务发布 · 步行通路'),form,presets);

  function syncDirections() {
    const edgeId = edge.value;
    const graph = snapshot?.graph;
    const channel = graph?.edges.find(item => item.id === edgeId);
    direction.replaceChildren();
    if (!channel) {
      direction.append(node('option','先选择通道',{value:''}));
      return;
    }
    const options = [
      [channel.a + '->' + channel.b, graph.nodes.find(n => n.id === channel.a)?.name + ' → ' +
        graph.nodes.find(n => n.id === channel.b)?.name + '（' + channel.name + '正向）'],
      [channel.b + '->' + channel.a, graph.nodes.find(n => n.id === channel.b)?.name + ' → ' +
        graph.nodes.find(n => n.id === channel.a)?.name + '（' + channel.name + '反向）'],
    ];
    for (const [value,text] of options) {
      const option = node('option',text,{value});
      direction.append(option);
    }
  }

  async function refresh() {
    try {
      snapshot = await json('/api/walk');
      if (disposed) return;
      version = snapshot.version;
      const current = edge.value;
      edge.replaceChildren();
      for (const channel of snapshot.graph.edges) {
        const option = node('option',channel.name + '（' + channel.id + '，步行约 ' + channel.minutes + ' 分钟）',
          {value:channel.id});
        edge.append(option);
      }
      if ([...edge.options].some(option => option.value === current)) edge.value = current;
      else edge.value = 'ch-main';
      syncDirections();
      status.textContent = '当前通路版本 ' + version + '，共 ' + snapshot.graph.edges.length + ' 条通道。';
      status.dataset.published = String(version);
    } catch (error) {
      status.textContent = error.message;
    }
  }

  edge.addEventListener('change',syncDirections);
  mode.addEventListener('change',() => {
    direction.disabled = mode.value !== 'exit-only';
  });
  direction.disabled = true;

  detourPreset.addEventListener('click',() => {
    edge.value = 'ch-main';
    syncDirections();
    mode.value = 'closed';
    direction.disabled = true;
    start.value = clock(545);
    end.value = clock(575);
    reason.value = '中央连廊临时封闭，观众改走庭院环线';
  });
  onewayPreset.addEventListener('click',() => {
    edge.value = 'ch-main';
    syncDirections();
    mode.value = 'exit-only';
    direction.disabled = false;
    direction.value = 'gallery->hall';
    start.value = clock(545);
    end.value = clock(575);
    reason.value = '中央连廊临时改为只出不进';
  });

  form.addEventListener('submit',async event => {
    event.preventDefault();
    submit.disabled = true;
    status.textContent = '正在发布通路安排';
    try {
      const payload = {
        version,edgeId:edge.value,mode:mode.value,
        start:parseClock(start.value),end:parseClock(end.value),reason:reason.value.trim(),
      };
      if (mode.value === 'exit-only') payload.dir = direction.value;
      const result = await post('/api/walk-change',payload);
      if (disposed) return;
      version = result.version;
      status.dataset.published = String(result.version);
      status.textContent = '通路安排已发布 · 版本 ' + result.version + '，观众计划正在更新衔接提示。';
      reason.value = '';
    } catch (error) {
      if (!disposed) status.textContent = error.message + '。请按最新通路版本重试。';
    } finally {
      submit.disabled = false;
    }
  });

  void state;
  void refresh();
  return () => { disposed = true; };
}
