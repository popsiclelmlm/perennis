// 控制台的「状态」页和「配置」抽屉：实时感知健康、此刻在做什么、当前能力、今日用量，并能热修改配置。

const $ = (id) => document.getElementById(id);
const svgNs = 'http://www.w3.org/2000/svg';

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

const pad = (value) => String(value).padStart(2, '0');
const clockTime = (ms) => {
  const date = new Date(ms);
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
};
const clip = (text, limit) => (text && text.length > limit ? `${text.slice(0, limit)}…` : text || '');
const number = (value) => Number(value || 0).toLocaleString('zh-CN');

function seconds(ms) {
  if (ms < 1000) return `${(ms / 1000).toFixed(1)} 秒`;
  const total = Math.round(ms / 1000);
  if (total < 60) return `${total} 秒`;
  if (total < 3600) return `${Math.floor(total / 60)} 分 ${total % 60} 秒`;
  return `${Math.floor(total / 3600)} 小时 ${Math.floor((total % 3600) / 60)} 分`;
}

/** 能力开关与对应的工具名 */
const capabilityTools = {
  runtimeStatus: ['read_runtime_status'],
  sourceSnapshots: ['read_source_snapshot'],
  notes: ['search_notes', 'read_note', 'write_note', 'update_note'],
  memory: ['memory_search', 'memory_read', 'memory_expand'],
  skills: ['skill_search', 'skill_describe'],
};
const capabilityNames = {
  runtimeStatus: '读取运行状态', sourceSnapshots: '读取订阅源快照', notes: '笔记读写', memory: '长期记忆', skills: '技能',
};
const originNames = { start: '启动参数', stored: '沿用上次配置', request: '控制台' };
const failureLabels = {
  'life.degraded': '故障', 'sensor.failed': '订阅源', 'action.failed': '工具', 'cognition.failed': '模型',
  'chat.failed': '对话', 'goal.failed': '目标', 'config.rejected': '配置',
};

let overview = null;

// ---------- 状态页 ----------

function fact(label, value, tone) {
  return [h('dt', { text: label }), h('dd', { class: tone || null, text: value })];
}

function renderHealth() {
  const { status, health } = overview;
  const beat = health.heartbeatAgeMs;
  const stale = health.online && beat !== null && beat > 3000;
  let badge = ['正常', 'ok'];
  if (!health.online) badge = [status.mode === 'stopped' ? '已停止' : '离线', 'muted'];
  else if (status.lifecycle === 'DEGRADED' || stale) badge = ['异常', 'bad'];
  else if (health.failuresLastHour) badge = ['有故障', 'warn'];
  $('health-badge').textContent = badge[0];
  $('health-badge').dataset.tone = badge[1];

  const lifecycleNames = { INITIALIZING: '初始化', ACTIVE: '处理中', IDLE: '空闲', RESTING: '休息', DEGRADED: '故障', STOPPED: '已停止' };
  $('health-facts').replaceChildren(
    ...fact('进程', health.online ? '在线（持有运行租约）' : '不在线', health.online ? 'ok' : 'muted'),
    ...fact('心跳', beat === null ? '从未' : `${seconds(beat)}前`, stale ? 'bad' : null),
    ...fact('状态', `${lifecycleNames[status.lifecycle] || status.lifecycle} · ${{ running: '运行', paused: '暂停', stopped: '停止' }[status.mode]}`),
    ...fact('近 1 小时故障', `${health.failuresLastHour} 次`, health.failuresLastHour ? 'warn' : null),
  );
  const alerts = $('alerts');
  if (!health.failures.length) alerts.replaceChildren();
  else {
    alerts.replaceChildren(...health.failures.slice(0, 5).map((failure) => h('li', {},
      h('time', { text: clockTime(failure.at) }),
      h('span', { class: 'chip failed', text: failureLabels[failure.type] || failure.type }),
      h('span', { class: 'text', text: failure.text }))));
  }
}

function renderActivity() {
  const { status, activity } = overview;
  const box = $('activity');
  const queue = activity.queue;
  const queueLine = h('p', { class: 'queue' },
    `待处理观察 ${queue.ready}`, queue.deferred ? ` · 推迟 ${queue.deferred}` : '',
    ` · 未回复对话 ${activity.unansweredChats}`);
  const current = activity.current;
  if (current) {
    const kind = { chat: '回答对话', observation: '处理观察', other: '思考' }[current.kind];
    const steps = current.steps.length ? h('ol', { class: 'steps' }, current.steps.map((step) => h('li', {},
      h('time', { text: clockTime(step.at) }), h('span', { text: stepText(step) })))) : null;
    box.replaceChildren(
      h('div', { class: 'doing' },
        h('span', { class: 'spinner', 'aria-hidden': 'true' }),
        h('div', {},
          h('b', { text: `正在${kind}` }),
          h('p', { class: 'subject', text: current.subject ? `「${clip(current.subject, 120)}」` : '' }),
          h('small', { text: `已 ${seconds(Date.now() - current.since)} · ${current.model}` }))),
      ...(steps ? [steps] : []), queueLine);
    return;
  }
  let idle = '空闲，等待新的观察或对话。';
  if (status.mode === 'stopped') idle = '已停止。';
  else if (!status.runtimeOnline) idle = '常驻进程不在线，不会处理任何事。';
  else if (status.mode === 'paused') idle = '暂停中，不调用模型；消息和观察在排队。';
  else if (queue.ready) idle = '有待处理的观察，马上会醒来。';
  box.replaceChildren(h('p', { class: 'idle', text: idle }), queueLine);
}

function stepText(step) {
  const names = {
    'goal.proposed': '提出目标', 'goal.accepted': '目标获准', 'goal.rejected': '目标被拒绝', 'goal.completed': '完成目标',
    'goal.failed': '目标失败', 'goal.resumed': '继续目标', 'action.completed': '调用成功', 'action.denied': '调用被拒绝',
    'action.failed': '调用失败',
  };
  return `${names[step.type] || step.type}${step.tool ? `：${step.tool}` : ''}`;
}

function renderCapabilities() {
  const { config } = overview;
  const meta = $('config-meta');
  const box = $('caps');
  const applied = config.applied;
  const notes = [];
  if (applied) notes.push(`生效于 ${clockTime(applied.at)}，来自${originNames[applied.origin] || applied.origin}`);
  if (config.pending) {
    notes.push(overview.status.runtimeOnline ? '有新配置等待生效（当前一轮结束后切换）' : '有新配置已保存，下次启动时生效');
  }
  if (config.rejected && (!applied || config.rejected.seq > applied.seq)) notes.push(`最近一次请求未生效：${config.rejected.error}`);
  meta.replaceChildren(...notes.map((text, index) => h('span', { class: index === 0 ? null : 'warn', text })));
  if (!applied) {
    box.replaceChildren(h('p', { class: 'idle', text: '常驻进程还没有上报配置。用新版 pnpm perennis start 启动后，这里显示他手里的工具。' }));
    return;
  }
  const c = applied.config;
  const chips = Object.entries(capabilityTools).flatMap(([key, tools]) => tools.map((tool) =>
    h('span', { class: `tool ${c.capabilities[key] ? 'on' : 'off'}`, title: capabilityNames[key], text: tool })));
  if (c.watch) chips.unshift(h('span', { class: 'tool on', title: '监控文件', text: 'read_observed_file' }));
  else chips.unshift(h('span', { class: 'tool off', title: '监控文件', text: 'read_observed_file' }));
  const rows = [
    h('div', { class: 'tools' }, chips),
    h('dl', { class: 'facts' },
      ...fact('订阅源', c.feeds.length ? c.feeds.map((feed) => `${feed.id}（每 ${feed.pollMinutes} 分钟）`).join('、') : '无'),
      ...fact('监控文件', c.watch ? c.watch.files.join('、') : '无'),
      ...fact('模型', c.model.model || '默认'),
      ...fact('决策', c.decision || '每条观察立即唤醒')),
  ];
  box.replaceChildren(...rows);
}

function renderUsage() {
  const { usage, budget } = overview;
  const metric = $('usage-metric').value;
  const totals = usage.totals;
  $('usage-totals').replaceChildren(
    ...fact('预算单位', `${number(totals.units)} / ${number(budget.daily)}`),
    ...fact('模型请求', number(totals.requests)),
    ...fact('tokens', number(totals.tokens)),
    ...fact('思考次数', number(totals.wakes)),
  );
  const width = 288;
  const height = 72;
  const gap = 2;
  const barWidth = (width - gap * 23) / 24;
  const max = Math.max(1, ...usage.hours.map((slot) => slot[metric]));
  const nowHour = Math.floor((overview.now - usage.dayStart) / 3_600_000);
  const svg = document.createElementNS(svgNs, 'svg');
  svg.setAttribute('viewBox', `0 0 ${width} ${height + 14}`);
  svg.setAttribute('preserveAspectRatio', 'none');
  for (const slot of usage.hours) {
    const value = slot[metric];
    const barHeight = value ? Math.max(2, (value / max) * height) : 1;
    const rect = document.createElementNS(svgNs, 'rect');
    rect.setAttribute('x', String(slot.hour * (barWidth + gap)));
    rect.setAttribute('y', String(height - barHeight));
    rect.setAttribute('width', String(barWidth));
    rect.setAttribute('height', String(barHeight));
    rect.setAttribute('rx', '1.5');
    rect.setAttribute('class', slot.hour === nowHour ? 'bar now' : slot.hour > nowHour ? 'bar future' : 'bar');
    const title = document.createElementNS(svgNs, 'title');
    title.textContent = `UTC ${pad(slot.hour)}:00 · 预算 ${slot.units} · 请求 ${slot.requests} · tokens ${slot.tokens} · 思考 ${slot.wakes}`;
    rect.append(title);
    svg.append(rect);
  }
  for (const hour of [0, 6, 12, 18]) {
    const label = document.createElementNS(svgNs, 'text');
    label.setAttribute('x', String(hour * (barWidth + gap)));
    label.setAttribute('y', String(height + 12));
    label.setAttribute('class', 'axis');
    label.textContent = `${pad(hour)}`;
    svg.append(label);
  }
  $('usage-chart').replaceChildren(svg);
  $('usage-chart').setAttribute('aria-label', `今日（UTC）每小时${$('usage-metric').selectedOptions[0].text}，峰值 ${number(max)}`);
}

export function renderStatus(next) {
  overview = next;
  renderHealth();
  renderActivity();
  renderCapabilities();
  renderUsage();
  trackSubmission();
}

/** 每秒刷新计时类文字 */
export function tickStatus() {
  if (overview) renderActivity();
}

// ---------- 配置抽屉 ----------

let api = null;
let toast = null;
let refresh = null;
let dirty = false;
let submitted = null;

const capabilityKeys = Object.keys(capabilityTools);

function feedRow(feed = { id: '', url: '', pollMinutes: 30 }) {
  const row = h('div', { class: 'feed-row' },
    h('input', { type: 'text', class: 'feed-id', 'aria-label': '订阅源 ID', placeholder: 'id，如 node-releases', value: feed.id, spellcheck: 'false' }),
    h('input', { type: 'url', class: 'feed-url', 'aria-label': '订阅源网址', placeholder: 'https://…/feed.xml', value: feed.url, spellcheck: 'false' }),
    h('input', { type: 'number', class: 'feed-poll', 'aria-label': '轮询间隔（分钟）', min: '5', step: '1', value: String(feed.pollMinutes) }),
    h('button', { type: 'button', class: 'link danger', 'aria-label': '删除订阅源', text: '删除' }));
  row.querySelector('button').addEventListener('click', () => {
    row.remove();
    markDirty();
  });
  return row;
}

function baseConfig() {
  const { config } = overview;
  return config.pending?.config ?? config.applied?.config ?? null;
}

function fill(config) {
  const empty = {
    capabilities: Object.fromEntries(capabilityKeys.map((key) => [key, false])),
    notesWorkspace: null, feeds: [], watch: null, model: { gateway: null, model: null, profile: null }, decision: null,
  };
  const c = config ?? empty;
  for (const key of capabilityKeys) $(`cap-${key}`).checked = Boolean(c.capabilities[key]);
  $('cfg-notes-workspace').value = c.notesWorkspace ?? '';
  $('cfg-feeds').replaceChildren(...c.feeds.map((feed) => feedRow(feed)));
  $('cfg-watch-workspace').value = c.watch?.workspace ?? '';
  $('cfg-watch-files').value = c.watch?.files.join('\n') ?? '';
  $('cfg-gateway').value = c.model.gateway ?? '';
  $('cfg-model').value = c.model.model ?? '';
  $('cfg-profile').value = c.model.profile ?? '';
  $('cfg-decision').value = c.decision ?? '';
  $('cfg-gateway').placeholder = `留空：${overview.defaults.gateway}`;
  $('cfg-model').placeholder = `留空：${overview.defaults.model}`;
  $('cfg-budget').value = String(overview.budget.daily);
  for (const node of document.querySelectorAll('#config-form [aria-invalid]')) node.removeAttribute('aria-invalid');
  updateDependents();
  dirty = false;
  setStatus(config ? '' : '常驻进程还没有上报配置，下面是空白配置。', config ? null : 'warn');
}

function collect() {
  const value = (id) => $(id).value.trim() || null;
  const files = $('cfg-watch-files').value.split('\n').map((line) => line.trim()).filter(Boolean);
  return {
    capabilities: Object.fromEntries(capabilityKeys.map((key) => [key, $(`cap-${key}`).checked])),
    notesWorkspace: value('cfg-notes-workspace'),
    feeds: [...$('cfg-feeds').children].map((row) => ({
      id: row.querySelector('.feed-id').value.trim(),
      url: row.querySelector('.feed-url').value.trim(),
      pollMinutes: Number(row.querySelector('.feed-poll').value),
    })),
    watch: files.length || value('cfg-watch-workspace') ? { workspace: value('cfg-watch-workspace') ?? '', files } : null,
    model: { gateway: value('cfg-gateway'), model: value('cfg-model'), profile: value('cfg-profile') },
    decision: value('cfg-decision'),
  };
}

function updateDependents() {
  for (const node of document.querySelectorAll('#config-form [data-needs]')) node.hidden = !$(node.dataset.needs).checked;
}

function markDirty() {
  dirty = true;
  setStatus('有未应用的改动。');
}

function setStatus(text, tone) {
  const node = $('config-status');
  node.textContent = text;
  if (tone) node.dataset.tone = tone;
  else delete node.dataset.tone;
}

/** 把服务端返回的出错字段映射到输入框 */
function fieldElement(field) {
  if (!field) return null;
  const feed = /^feeds\[(\d+)\](?:\.(id|url|pollMinutes))?/.exec(field);
  if (feed) {
    const row = $('cfg-feeds').children[Number(feed[1])];
    return row?.querySelector({ id: '.feed-id', url: '.feed-url', pollMinutes: '.feed-poll' }[feed[2] || 'url']) ?? null;
  }
  if (field.startsWith('watch.files')) return $('cfg-watch-files');
  if (field.startsWith('capabilities.')) return $(`cap-${field.slice(13)}`);
  return $({
    notesWorkspace: 'cfg-notes-workspace', 'watch.workspace': 'cfg-watch-workspace', 'model.gateway': 'cfg-gateway',
    'model.model': 'cfg-model', 'model.profile': 'cfg-profile', decision: 'cfg-decision', feeds: 'cfg-feed-add',
  }[field] ?? '');
}

const fieldNames = {
  notesWorkspace: '笔记工作区', 'watch.workspace': '监控工作区', 'model.gateway': '网关地址', 'model.model': '模型 ID',
  'model.profile': '模型配置文件', decision: '决策策略', feeds: '订阅源',
};

function trackSubmission() {
  if (!submitted || !overview) return;
  const { config, status } = overview;
  if (config.rejected?.requestSeq === submitted) {
    setStatus(`未生效：${config.rejected.error}`, 'bad');
    toast('配置未生效，原配置继续运行');
    submitted = null;
  } else if (config.applied && (config.applied.requestSeq ?? 0) >= submitted) {
    setStatus(`已生效（${clockTime(config.applied.at)}）。`, 'ok');
    toast('配置已生效');
    submitted = null;
  } else if (!status.runtimeOnline) {
    setStatus('已保存。常驻进程不在线，下次运行 pnpm perennis start（不带能力参数）时生效。', 'warn');
  } else if (overview.activity.current) {
    setStatus('已提交，等他结束当前这一轮后切换…');
  } else {
    setStatus('已提交，正在切换…');
  }
}

function open() {
  if (!overview) return;
  fill(baseConfig());
  $('config').hidden = false;
  document.body.classList.add('drawer-open');
  $('config-close').focus();
}

function close() {
  if (dirty && !confirm('有未应用的改动，确定关闭？')) return;
  $('config').hidden = true;
  document.body.classList.remove('drawer-open');
  $('btn-config').focus();
}

export function setupConfig(options) {
  ({ api, toast, refresh } = options);
  $('btn-config').addEventListener('click', open);
  $('caps-edit').addEventListener('click', open);
  document.querySelector('.budget').addEventListener('click', open);
  $('config-close').addEventListener('click', close);
  $('config').addEventListener('click', (event) => { if (event.target === $('config')) close(); });
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape' && !$('config').hidden) close(); });
  $('config-form').addEventListener('input', (event) => {
    if (event.target.id === 'cfg-budget') return;
    event.target.removeAttribute('aria-invalid');
    markDirty();
  });
  $('config-form').addEventListener('change', updateDependents);
  $('cfg-feed-add').addEventListener('click', () => {
    const row = feedRow();
    $('cfg-feeds').append(row);
    row.querySelector('input').focus();
    markDirty();
  });
  $('config-reset').addEventListener('click', () => fill(baseConfig()));
  $('cfg-budget-unlimited').addEventListener('click', () => { $('cfg-budget').value = '1000000'; });
  $('cfg-budget-save').addEventListener('click', async () => {
    const units = Number($('cfg-budget').value);
    if (!Number.isSafeInteger(units) || units < 0) {
      $('cfg-budget').setAttribute('aria-invalid', 'true');
      toast('预算必须是不小于 0 的整数');
      return;
    }
    try {
      if (!confirm('每日预算将立即生效。确定保存？')) return;
      await api('/api/budget', { method: 'POST', body: { units, confirmed: true } });
      toast(`每日预算已改为 ${number(units)}，立即生效`);
      await refresh();
    } catch (error) {
      toast(`保存预算失败：${error.message}`);
    }
  });
  $('config-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    for (const node of document.querySelectorAll('#config-form [aria-invalid]')) node.removeAttribute('aria-invalid');
    $('config-apply').disabled = true;
    try {
      if (!confirm('配置将在当前一轮结束后生效。确定应用？')) return;
      const result = await api('/api/config', { method: 'POST', body: { config: collect(), confirmed: true } });
      submitted = result.seq;
      dirty = false;
      fill(result.config);
      setStatus('已提交…');
      await refresh();
    } catch (error) {
      const element = fieldElement(error.field);
      if (element) {
        element.setAttribute('aria-invalid', 'true');
        element.focus();
      }
      const name = fieldNames[error.field] ? `${fieldNames[error.field]}：` : '';
      setStatus(`${name}${error.message}`, 'bad');
    } finally {
      $('config-apply').disabled = false;
    }
  });
}
