// Perennis 本地控制台前端：对话、此刻状态、目标与动态。无构建步骤，原生 ES 模块。
import { renderStatus, setupConfig, tickStatus } from './panels.js';
import { api as request, fetchApi } from './client.js';

const $ = (id) => document.getElementById(id);

/** 创建 DOM 节点；文本一律走 textContent，避免注入 */
function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else node.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat()) {
    if (child === undefined || child === null || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

let instance;
const api = (path, options) => request(`/api/i/${instance}/${path.slice(5)}`, options);

// ---------- 时间 ----------
const pad = (value) => String(value).padStart(2, '0');
function clockTime(ms) {
  const date = new Date(ms);
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}
function ago(ms, now = Date.now()) {
  const seconds = Math.max(0, Math.round((now - ms) / 1000));
  if (seconds < 10) return '刚刚';
  if (seconds < 60) return `${seconds} 秒前`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} 小时前`;
  const date = new Date(ms);
  return `${date.getMonth() + 1}月${date.getDate()}日 ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

// ---------- 事件描述 ----------
const toolNames = {
  read_runtime_status: '读取自身状态',
  read_observed_file: '核对变化的文件',
  read_source_snapshot: '阅读信息源原文',
  write_note: '写笔记',
  search_notes: '检索笔记',
  read_note: '读笔记',
  propose_goal: '提出目标',
};
const reasons = {
  no_verified_action: '看过后认为不需要行动',
  observation_not_authorized: '没有处理这类观察的权限',
  daily_budget: '今日预算已用完',
  attempts_exhausted: '多次尝试都没成功',
  interrupted: '被中断',
  cognition_failed: '思考过程出错',
  observed_source_unavailable: '观察到的内容已经不可用',
  control_interruption: '被暂停或停止打断',
};
const lifecycleNames = {
  INITIALIZING: '初始化', ACTIVE: '工作中', IDLE: '空闲', RESTING: '休息', DEGRADED: '故障', STOPPED: '已停止',
};

const goalTitles = new Map();
const tool = (name) => toolNames[name] || name;
const reason = (code) => reasons[code] || code;
const clip = (text, limit = 80) => (text && text.length > limit ? `${text.slice(0, limit)}…` : text || '');

/** 观察的可读摘要 */
function observationText(event) {
  const payload = event.payload || {};
  if (payload.type === 'operator.observation') return `收到你的观察：${clip(payload.text)}`;
  if (payload.path) return `发现文件变化：${payload.path}`;
  if (payload.title) return `读到新条目：${clip(payload.title)}`;
  const data = payload.data || {};
  if (data.path) return `发现文件变化：${data.path}`;
  if (data.title) return `读到新条目：${clip(data.title)}`;
  return `收到观察（${event.source}）`;
}

/** 把事件翻译成一句中文；返回 null 表示不展示 */
function describe(event) {
  const p = event.payload || {};
  const goal = () => goalTitles.get(p.goalId) || '目标';
  switch (event.type) {
    case 'life.initialized': return { cat: 'life', text: `诞生了，身份 ${p.id}` };
    case 'life.started': return { cat: 'life', text: '启动了' };
    case 'life.recovered': return { cat: 'life', text: '从上次中断中恢复' };
    case 'life.paused': return { cat: 'life', text: '被暂停' };
    case 'life.resumed': return { cat: 'life', text: '恢复运行' };
    case 'life.shutdown': return { cat: 'life', text: '停止运行' };
    case 'life.wake': return { cat: 'think', text: '醒来处理新的观察' };
    case 'life.idle': return { cat: 'life', text: '回到空闲' };
    case 'life.degraded': return { cat: 'fail', text: `出现故障（${p.error || '未知'}）` };
    case 'life.session_released': return { cat: 'life', text: '释放了运行租约' };
    case 'perception.observed': return { cat: 'perceive', text: observationText(event) };
    case 'sensor.baseline': return { cat: 'perceive', text: '建立了文件基线' };
    case 'sensor.failed': return { cat: 'fail', text: '感知器出错' };
    case 'policy.loaded': return { cat: 'life', text: '加载了策略文件', sub: p.path };
    case 'config.requested': return { cat: 'life', text: '收到新的配置' };
    case 'config.applied': return { cat: 'life', text: '配置已生效', sub: { start: '来自启动参数', stored: '沿用上次配置', request: '来自控制台' }[p.origin] };
    case 'config.rejected': return { cat: 'fail', text: '配置未生效', sub: p.error };
    case 'life.budget_changed': return { cat: 'life', text: `每日预算 ${p.from} → ${p.to}` };
    case 'cognition.requested': return { cat: 'think', text: '开始思考', sub: p.model };
    case 'cognition.completed':
      return { cat: 'think', text: '思考结束', sub: `${p.modelRequests} 次模型请求 · ${p.totalTokens} tokens` };
    case 'cognition.failed': return { cat: 'fail', text: `思考失败（${p.error}）` };
    case 'goal.proposed': goalTitles.set(p.goalId, p.title); return { cat: 'goal', text: `提出目标：${p.title}`, sub: clip(p.rationale, 120) };
    case 'goal.accepted': goalTitles.set(p.goalId, p.title); return { cat: 'goal', text: `目标获准：${p.title}` };
    case 'goal.rejected': return { cat: 'fail', text: `目标被拒绝：${goal()}`, sub: p.reason };
    case 'goal.resumed': return { cat: 'goal', text: `继续目标：${goal()}`, sub: `第 ${p.attempt} 次尝试` };
    case 'goal.completed': return { cat: 'act', text: `完成目标：${goal()}` };
    case 'goal.failed': return { cat: 'fail', text: `目标失败：${goal()}`, sub: reason(p.reason) };
    case 'action.completed': return { cat: 'act', text: `${tool(p.tool)}` };
    case 'action.denied': return { cat: 'fail', text: `${tool(p.tool)} 被拒绝`, sub: p.reason };
    case 'action.failed': return { cat: 'fail', text: `${tool(p.tool)} 失败`, sub: reason(p.reason) };
    case 'experience.recorded': return { cat: 'act', text: '记下了这次经验' };
    case 'autonomy.skipped': return { cat: 'think', text: reason(p.reason) };
    case 'autonomy.completed': return { cat: 'act', text: '处理完毕' };
    case 'autonomy.failed': return { cat: 'fail', text: `放弃处理：${reason(p.reason)}` };
    case 'autonomy.retry_scheduled': return { cat: 'think', text: `稍后重试（${reason(p.reason)}）` };
    case 'autonomy.deferred': return { cat: 'think', text: `推迟到明天（${reason(p.reason)}）` };
    case 'regulation.breaker_opened': return { cat: 'fail', text: '连续失败，暂时停用相关能力' };
    default:
      if (event.type.startsWith('memory.')) return { cat: 'think', text: `记忆：${event.type.slice(7)}` };
      return { cat: 'life', text: event.type };
  }
}

// ---------- 状态 ----------
const state = {
  cursor: 0,
  overview: null,
  /** 对话条目：chat.message 或操作者观察，按 id 索引 */
  items: new Map(),
  /** 相关事件按 correlationId 挂到对话条目上 */
  traces: new Map(),
  /** 尚未结束的思考：correlationId → 开始时间 */
  thinking: new Map(),
  lastActivity: null,
  filter: 'all',
};
const timelineLimit = 500;

// ---------- 对话 ----------
function threadEmpty() {
  const thread = $('thread');
  if (!thread.querySelector('.msg')) {
    thread.replaceChildren(h('li', { class: 'empty', text: '还没有对话。问问他在做什么，或者切到「交给他处理」给他一件事。' }));
  } else {
    thread.querySelector('.empty')?.remove();
  }
}

function nearBottom() {
  const thread = $('thread');
  return thread.scrollHeight - thread.scrollTop - thread.clientHeight < 80;
}

function addItem(event) {
  if (state.items.has(event.id)) return;
  const observe = event.type === 'perception.observed';
  const text = event.payload?.text || '';
  const stick = nearBottom();
  const reply = h('li', { class: 'msg him pending' },
    h('span', { class: 'meta', text: observe ? '他的处理' : 'Perennis' }),
    h('div', { class: 'bubble typing', 'aria-label': '正在处理' }, h('i'), h('i'), h('i')),
    h('ul', { class: 'trace' }));
  const mine = h('li', { class: `msg me${observe ? ' observe' : ''}` },
    h('span', { class: 'meta', text: `${observe ? '交给他处理' : '你'} · ${clockTime(event.timestamp)}` }),
    h('div', { class: 'bubble', text }));
  $('thread').append(mine, reply);
  state.items.set(event.id, { event, observe, reply, done: false });
  threadEmpty();
  if (stick) $('thread').scrollTop = $('thread').scrollHeight;
}

function finishItem(item, text, failed) {
  const bubble = item.reply.querySelector('.bubble');
  bubble.className = 'bubble';
  bubble.removeAttribute('aria-label');
  bubble.textContent = text;
  item.reply.classList.remove('pending');
  item.reply.classList.toggle('failed', failed);
  item.done = true;
}

/** 处理与某条对话或观察关联的事件 */
function annotate(event) {
  const item = state.items.get(event.correlationId);
  if (!item) return;
  const stick = nearBottom();
  const p = event.payload || {};
  if (event.type === 'chat.replied') finishItem(item, p.text, false);
  else if (event.type === 'chat.failed') {
    finishItem(item, p.reason === 'daily_budget' ? '今日预算已用完，他暂时无法回复。' : `回复失败：${reason(p.reason)}`, true);
  } else if (event.id !== item.event.id) {
    const described = describe(event);
    const trace = item.reply.querySelector('.trace');
    if (described && event.type !== 'cognition.requested') trace.append(h('li', { text: described.text }));
    if (item.observe && !item.done) {
      if (event.type === 'goal.completed') finishItem(item, `完成了目标：${goalTitles.get(p.goalId) || ''}`, false);
      else if (event.type === 'goal.failed') finishItem(item, `目标没完成：${reason(p.reason)}`, true);
      else if (event.type === 'goal.rejected') finishItem(item, `目标被拒绝：${p.reason}`, true);
      else if (event.type === 'autonomy.skipped') finishItem(item, `看过了：${reason(p.reason)}`, false);
      else if (event.type === 'autonomy.failed') finishItem(item, `放弃处理：${reason(p.reason)}`, true);
      else if (event.type === 'autonomy.deferred') finishItem(item, '今日预算已用完，推迟到明天处理。', true);
    }
  }
  if (stick) $('thread').scrollTop = $('thread').scrollHeight;
}

// ---------- 动态 ----------
function timelineRow(event, fresh) {
  const described = describe(event);
  if (!described) return null;
  const row = h('li', { class: fresh ? 'fresh' : undefined, 'data-cat': described.cat },
    h('time', { datetime: new Date(event.timestamp).toISOString(), text: clockTime(event.timestamp), title: new Date(event.timestamp).toLocaleString() }),
    h('span', { class: `dot ${described.cat}` }),
    h('span', { class: 'text' }, described.text, described.sub ? h('small', { text: described.sub }) : null));
  if (state.filter !== 'all' && !matchesFilter(described.cat)) row.hidden = true;
  return row;
}

function matchesFilter(cat) {
  if (state.filter === 'all') return true;
  if (state.filter === 'act') return cat === 'act' || cat === 'fail';
  return cat === state.filter;
}

function addTimeline(event, fresh) {
  const row = timelineRow(event, fresh);
  if (!row) return;
  const list = $('timeline');
  list.querySelector('.empty')?.remove();
  list.prepend(row);
  while (list.children.length > timelineLimit) list.lastElementChild.remove();
}

// ---------- 事件入口 ----------
function ingest(event, fresh) {
  if (event.seq > state.cursor) state.cursor = event.seq;
  const isOperatorObservation = event.type === 'perception.observed' && event.source === 'operator';
  if (event.type === 'chat.message' || isOperatorObservation) addItem(event);
  if (event.correlationId) annotate(event);
  if (event.type === 'cognition.requested') state.thinking.set(event.correlationId, event);
  if (event.type === 'cognition.completed' || event.type === 'cognition.failed') state.thinking.delete(event.correlationId);
  if (!event.type.startsWith('chat.')) {
    addTimeline(event, fresh);
    state.lastActivity = event;
  }
  renderNow();
}

// ---------- 此刻 / 顶栏 ----------
function renderNow() {
  const overview = state.overview;
  if (!overview) return;
  const { status } = overview;
  let text;
  if (status.mode === 'stopped') text = '已停止。用 pnpm perennis start --restart-stopped 重新启动。';
  else if (!status.runtimeOnline) text = '不在线。运行 pnpm perennis start 后他才会思考和回复；现在发的消息会排队。';
  else if (status.mode === 'paused') text = '暂停中，不会调用模型。恢复后继续处理排队的消息和观察。';
  else if (status.lifecycle === 'DEGRADED') text = '出现故障，需要查看事件并重启。';
  else if (state.thinking.size) {
    const [correlationId, started] = [...state.thinking.entries()].at(-1);
    const item = state.items.get(correlationId);
    const about = item ? `「${clip(item.event.payload?.text, 30)}」` : '新的观察';
    text = `正在思考${about}，已经 ${Math.max(1, Math.round((Date.now() - started.timestamp) / 1000))} 秒`;
  } else if (status.lifecycle === 'ACTIVE') text = '正在处理观察';
  else {
    const last = state.lastActivity ? describe(state.lastActivity) : null;
    text = last ? `空闲。最近一件事：${last.text}（${ago(state.lastActivity.timestamp)}）` : '空闲，还没有做过什么。';
  }
  $('now-text').textContent = text;
}

function renderOverview() {
  const { status, budget, goals } = state.overview;
  document.title = `${status.id} · Perennis`;
  $('identity').textContent = status.id;
  let pulse = 'offline';
  let line = '不在线';
  if (status.mode === 'stopped') { pulse = 'stopped'; line = '已停止'; }
  else if (status.lifecycle === 'DEGRADED') { pulse = 'degraded'; line = '故障'; }
  else if (status.runtimeOnline && status.mode === 'paused') { pulse = 'paused'; line = '暂停中'; }
  else if (status.runtimeOnline) {
    pulse = status.lifecycle === 'ACTIVE' || state.thinking.size ? 'active' : 'idle';
    line = `在线 · ${lifecycleNames[status.lifecycle] || status.lifecycle}`;
  } else if (status.mode === 'paused') line = '不在线 · 已暂停';
  $('pulse').dataset.state = pulse;
  $('state-line').textContent = `${line} · 诞生于 ${new Date(status.createdAt).toLocaleDateString()}`;

  const used = budget.usedToday;
  const ratio = budget.daily > 0 ? Math.min(1, used / budget.daily) : 1;
  $('budget-bar').style.width = `${ratio * 100}%`;
  $('budget-bar').classList.toggle('full', ratio >= 1);
  $('budget-text').textContent = `${used} / ${budget.daily}`;

  $('btn-pause').disabled = status.mode !== 'running';
  $('btn-resume').disabled = status.mode !== 'paused';
  $('btn-stop').disabled = status.mode === 'stopped';

  const hint = $('hint');
  hint.classList.remove('warn');
  if (budget.daily === 0) {
    hint.textContent = '每日预算为 0，他无法调用模型。点右上角「配置」设置预算。';
    hint.classList.add('warn');
  } else if (used >= budget.daily) {
    hint.textContent = '今日预算已用完，消息要等到明天（UTC）才会处理。';
    hint.classList.add('warn');
  } else if (!status.runtimeOnline) {
    hint.textContent = '他现在不在线，消息会在他启动后处理。';
  } else {
    hint.textContent = document.querySelector('input[name="mode"]:checked').value === 'chat'
      ? '聊天只回答问题，不会去做事；每次回复消耗 1–3 个预算单位。'
      : '他会把这当作一条观察，自己判断要不要定目标去做。';
  }

  for (const goal of goals) goalTitles.set(goal.id, goal.title);
  const statusNames = { accepted: '进行中', completed: '已完成', failed: '失败' };
  const list = $('goals');
  $('goal-count').textContent = goals.length ? `${goals.filter((goal) => goal.status === 'accepted').length} 进行中` : '';
  if (!goals.length) list.replaceChildren(h('li', { class: 'empty', text: '还没有目标' }));
  else {
    const open = new Set([...list.querySelectorAll('details[open]')].map((node) => node.dataset.id));
    list.replaceChildren(...goals.map((goal) => h('li', { class: 'goal' },
      h('details', { 'data-id': goal.id, open: open.has(goal.id) },
        h('summary', {},
          h('span', { class: `chip ${goal.status}`, text: statusNames[goal.status] || goal.status }),
          h('span', { class: 'title', text: goal.title }),
          h('time', { class: 'chip', text: ago(goal.createdAt) })),
        h('p', { class: 'why', text: goal.rationale }),
        goal.work?.lastError ? h('p', { class: 'why', text: `最近错误：${reason(goal.work.lastError)}` }) : null))));
  }
  renderNow();
}

async function refreshOverview() {
  try {
    state.overview = await api('/api/overview');
    renderOverview();
    renderStatus(state.overview);
  } catch (error) {
    $('state-line').textContent = `连接失败：${error.message}`;
    $('pulse').dataset.state = 'offline';
  }
}

// ---------- 实时流 ----------
async function stream() {
  for (;;) {
    try {
      const response = await fetchApi(`/api/i/${instance}/history-stream?after=${state.cursor}`);
      if (response.status === 401) { $('gate').hidden = false; return; }
      if (!response.ok || !response.body) throw new Error('stream');
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += value;
        const lines = buffer.split('\n');
        buffer = lines.pop();
        for (const line of lines) {
          if (!line) continue;
          const message = JSON.parse(line);
          if (message.kind === 'event') {
            ingest(message.event, true);
            if (/^(life|goal|chat)\./.test(message.event.type)) refreshOverview();
          } else if (message.kind === 'ping' && message.cursor > state.cursor) state.cursor = message.cursor;
        }
      }
    } catch {
      // 断线后稍等重连，从游标继续
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}

// ---------- 交互 ----------
function toast(message) {
  const node = $('toast');
  node.textContent = message;
  node.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { node.hidden = true; }, 3200);
}

async function control(action) {
  if (action === 'stop' && !confirm('停止后需要在终端用 start --restart-stopped 才能重新启动。确定停止？')) return;
  try {
    await api('/api/control', { method: 'POST', body: { action, confirmed: action === 'stop' } });
    await refreshOverview();
  } catch (error) {
    toast(error.message);
  }
}

function setupComposer() {
  const input = $('input');
  const form = $('composer');
  const resize = () => {
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight + 2, 180)}px`;
  };
  input.addEventListener('input', resize);
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      form.requestSubmit();
    }
  });
  for (const radio of document.querySelectorAll('input[name="mode"]')) {
    radio.addEventListener('change', () => {
      input.placeholder = radio.value === 'chat' ? '问问他在做什么…' : '描述一件你希望他留意或处理的事…';
      if (state.overview) renderOverview();
    });
  }
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    const mode = document.querySelector('input[name="mode"]:checked').value;
    $('send').disabled = true;
    try {
      await api(mode === 'chat' ? '/api/chat' : '/api/observe', { method: 'POST', body: { text } });
      input.value = '';
      resize();
      $('thread').scrollTop = $('thread').scrollHeight;
    } catch (error) {
      toast(`发送失败：${error.message}`);
    } finally {
      $('send').disabled = false;
      input.focus();
    }
  });
}

function setupTabs() {
  for (const button of document.querySelectorAll('.tabs button')) {
    button.addEventListener('click', () => {
      document.querySelector('.layout').dataset.active = button.dataset.tab;
      for (const other of document.querySelectorAll('.tabs button')) other.setAttribute('aria-pressed', String(other === button));
    });
  }
}

function setupSideTabs() {
  const show = (view) => {
    for (const button of document.querySelectorAll('.side-tabs button')) button.setAttribute('aria-selected', String(button.dataset.view === view));
    for (const panel of document.querySelectorAll('.side-view')) panel.hidden = panel.dataset.view !== view;
    try { localStorage.setItem('perennis-side-view', view); } catch { /* 无痕模式下不记住 */ }
  };
  for (const button of document.querySelectorAll('.side-tabs button')) button.addEventListener('click', () => show(button.dataset.view));
  let saved = null;
  try { saved = localStorage.getItem('perennis-side-view'); } catch { /* 同上 */ }
  show(saved === 'feed' ? 'feed' : 'status');
  $('usage-metric').addEventListener('change', () => { if (state.overview) renderStatus(state.overview); });
}

function setupFilter() {
  $('filter').addEventListener('change', (event) => {
    state.filter = event.target.value;
    for (const row of $('timeline').children) {
      if (row.dataset.cat) row.hidden = !matchesFilter(row.dataset.cat);
    }
  });
}

export async function mountRuntime(id) {
  if (instance === id) return;
  if (instance) {
    location.reload();
    return;
  }
  instance = id;
  setupComposer();
  setupTabs();
  setupFilter();
  setupSideTabs();
  setupConfig({ api, toast, refresh: refreshOverview });
  $('btn-pause').addEventListener('click', () => control('pause'));
  $('btn-resume').addEventListener('click', () => control('resume'));
  $('btn-stop').addEventListener('click', () => control('stop'));

  await refreshOverview();
  try {
    const history = await api('/api/history');
    // 先灌入目标标题，再按时间顺序合并活动与对话
    const merged = [...history.events, ...history.chat].sort((left, right) => left.seq - right.seq);
    const seen = new Set();
    for (const event of merged) {
      if (seen.has(event.seq)) continue;
      seen.add(event.seq);
      ingest(event, false);
    }
    state.cursor = Math.max(state.cursor, history.cursor);
    // 比活动窗口更早的观察，处理结果已不在本次加载的事件里
    const oldest = history.events[0]?.seq ?? Infinity;
    for (const item of state.items.values()) {
      if (item.observe && !item.done && item.event.seq < oldest) finishItem(item, '较早的记录，处理结果见目标列表。', false);
    }
    // 历史里没有收尾的思考视为已结束，避免“正在思考”一直挂着
    for (const [id, started] of state.thinking) if (Date.now() - started.timestamp > 120_000) state.thinking.delete(id);
  } catch (error) {
    toast(`读取历史失败：${error.message}`);
  }
  if (!$('timeline').children.length) $('timeline').append(h('li', { class: 'empty', text: '暂无动态' }));
  threadEmpty();
  $('thread').scrollTop = $('thread').scrollHeight;
  renderOverview();
  setInterval(refreshOverview, 2000);
  setInterval(() => { renderNow(); tickStatus(); }, 1000);
  stream();
}
