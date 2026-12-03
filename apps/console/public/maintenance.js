import { api, bindForm, button, empty, errorText, h, json, label, localTime, post, section, table } from './client.js';

const messages = {
  stop: '停止后需要使用「从停止状态重启」才能继续。确定停止？',
  restart: '将以登记的配置重新启动已停止的智能体。确定重启？',
  'tunnel-rebuild': '重建隧道可能暂时中断搜索。确定执行？',
};

const processes = { start: '启动常驻', once: '只跑一轮', pause: '暂停', resume: '恢复', stop: '停止', restart: '从停止状态重启', 'tunnel-rebuild': '重建隧道' };

function processPanel(endpoint, signal) {
  const state = h('div', {}, empty('正在读取状态…'));
  const controls = h('div', { class: 'ops-actions' });
  const result = h('div', { role: 'status' });
  let submitting = false;
  async function refresh() {
    try {
      const data = await api(endpoint('process'), { signal });
      const { status, logs, pid } = data;
      state.replaceChildren(h('div', {},
        h('p', { text: status ? `${status.lifecycle} · ${status.mode} · ${status.runtimeOnline ? '在线' : pid ? '启动或退出中' : '离线'}`
          : pid ? '正在启动' : '尚未启动' }),
        h('p', { class: 'ops-muted', text: `PID ${pid ?? '—'} · 启动时间 ${localTime(data.launchedAt)} · 运行 ${data.uptimeMs == null ? '—' : Math.floor(data.uptimeMs / 1000) + ' 秒'}` }),
        logs ? h('p', { class: 'ops-muted', text: `日志 ${logs.out} · ${logs.err}` }) : null));
      const enabled = { start: data.canStart && !pid && !status?.runtimeOnline && status?.mode !== 'stopped',
        once: data.canStart && !pid && !status?.runtimeOnline && status?.mode !== 'stopped',
        pause: status?.mode === 'running', resume: status?.mode === 'paused',
        stop: Boolean(status && status.mode !== 'stopped'),
        restart: data.canStart && !pid && !status?.runtimeOnline && status?.mode === 'stopped',
        'tunnel-rebuild': data.tunnelConfigured };
      for (const control of controls.children) control.disabled = submitting || !enabled[control.dataset.command];
    } catch (error) { if (!signal.aborted) state.replaceChildren(errorText(error)); }
  }
  for (const [action, title] of Object.entries(processes)) {
    const control = button(title, async () => {
      if (messages[action] && !confirm(messages[action])) return;
      result.replaceChildren();
      submitting = true;
      for (const item of controls.children) item.disabled = true;
      try {
        const value = await post(endpoint('process'), { action, confirmed: Boolean(messages[action]) });
        const text = value.pid ? `后台进程 PID ${value.pid}，请查看状态或日志`
          : action === 'tunnel-rebuild' ? '已执行隧道重建' : '已提交生命周期操作';
        result.replaceChildren(h('div', {}, h('p', { text }), value.dependencies ? json(value.dependencies) : null));
      } catch (error) { result.replaceChildren(errorText(error)); }
      finally { submitting = false; await refresh(); }
    });
    control.dataset.command = action;
    control.disabled = true;
    if (action === 'stop') control.classList.add('danger');
    controls.append(control);
  }
  void refresh();
  const interval = setInterval(refresh, 1500);
  signal.addEventListener('abort', () => clearInterval(interval), { once: true });
  return section('进程管理', state, controls, result);
}

function logsPanel(endpoint, signal) {
  const stream = h('select', { name: 'stream' }, h('option', { value: 'out', text: '标准输出' }),
    h('option', { value: 'err', text: '标准错误' }));
  const q = h('input', { type: 'search', name: 'q' });
  const form = h('form', { class: 'ops-form' }, label('日志流', stream), label('关键字', q), h('button', { type: 'submit', text: '筛选' }));
  const result = h('div', {}, empty('正在读取日志…'));
  let query = '';
  let running = false;
  async function refresh() {
    if (running || signal.aborted) return;
    running = true;
    try {
      const { lines, truncated } = await api(`${endpoint('logs')}?${new URLSearchParams({ stream: stream.value, q: query })}`, { signal });
      result.replaceChildren(h('div', {}, truncated ? h('p', { class: 'ops-muted', text: '显示最近的日志窗口' }) : null,
        lines.length ? json(lines.join('\n')) : empty('没有匹配的日志')));
    } catch (error) { if (!signal.aborted) result.replaceChildren(errorText(error)); }
    finally { running = false; }
  }
  form.addEventListener('submit', (event) => { event.preventDefault(); query = q.value; void refresh(); });
  stream.addEventListener('change', refresh);
  void refresh();
  const interval = setInterval(refresh, 1500);
  signal.addEventListener('abort', () => clearInterval(interval), { once: true });
  return section('实时日志', form, result);
}

async function configPanel(content, endpoint, signal) {
  try {
    const state = await api(endpoint('config'), { signal });
    const { config, file, editable } = state;
    let version = state.sha256;
    const result = h('div', { role: 'status' });
    const form = h('form', { class: 'ops-form' },
      label('轮间隔（毫秒）', h('input', { name: 'intervalMs', type: 'number', min: 1, value: config.intervalMs, required: true })),
      label('轮次超时（毫秒）', h('input', { name: 'episodeMaxMs', type: 'number', min: 1, value: config.episodeMaxMs, required: true })),
      config.model.mode === 'gateway' ? label('模型超时（毫秒）', h('input', { name: 'modelTimeoutMs', type: 'number', min: 1000,
        value: config.model.timeoutMs ?? '' })) : null,
      label('搜索提供方', h('select', { name: 'provider' }, ['searxng', 'brave'].map((value) =>
        h('option', { value, text: value, selected: config.search.provider === value })))),
      label('搜索地址', h('input', { name: 'endpoint', type: 'url', value: config.search.endpoint, required: true })),
      label('模型限额（JSON）', h('textarea', { name: 'modelLimits', rows: 4, spellcheck: 'false' },
        JSON.stringify(config.modelLimits ?? {}, null, 2))),
      h('button', { type: 'submit', text: '保存配置' }));
    bindForm(form, result, async ({ intervalMs, episodeMaxMs, modelTimeoutMs, modelLimits, provider, endpoint: searchUrl }) => {
      if (!confirm('配置保存后，下次启动智能体时生效。确定保存？')) return;
      const value = await post(endpoint('config'), { sha256: version, confirmed: true, config: {
        intervalMs: Number(intervalMs), episodeMaxMs: Number(episodeMaxMs), modelLimits: JSON.parse(modelLimits),
        ...(modelTimeoutMs ? { modelTimeoutMs: Number(modelTimeoutMs) } : {}), search: { provider, endpoint: searchUrl },
      } });
      version = value.sha256;
      result.replaceChildren(h('p', { text: `配置已保存 · 重启后生效 · 备份 ${value.backup}` }));
    });
    content.replaceChildren(h('p', { class: 'ops-muted', text: file }), editable ? form : empty('此配置文件只读'),
      result, h('details', {}, h('summary', { text: '查看当前配置' }), json(config)));
  } catch (error) { content.replaceChildren(errorText(error)); }
}

function backupPanel(endpoint, signal) {
  const result = h('div', { role: 'status' });
  const list = h('div', {}, empty('正在读取备份…'));
  const governance = h('input', { placeholder: '受治理备份必填' });
  const refresh = async () => {
    try {
      const rows = await api(endpoint('backups'), { signal });
      list.replaceChildren(table(['备份', '时间', '方式', '恢复'], rows.map((item) => [
        item.id, localTime(item.createdAt), item.managed ? '受治理归档' : 'SQLite',
        button('恢复备份', async () => {
          if (!confirm('将在新目录恢复数据库和工作区。现有实例继续使用原数据库。确定恢复？')) return;
          try {
            const restored = await post(endpoint('restore'), { backup: item.id, governance: governance.value || undefined, confirmed: true });
            result.replaceChildren(h('p', { text: `已恢复。可从总览登记数据库 ${restored.database}` }));
          } catch (error) { result.replaceChildren(errorText(error)); }
        }),
      ]), '暂无备份'));
    } catch (error) { list.replaceChildren(errorText(error)); }
  };
  const save = button('创建备份', async () => {
    save.disabled = true;
    try { await post(endpoint('backup')); await refresh(); }
    catch (error) { result.replaceChildren(errorText(error)); }
    finally { save.disabled = false; }
  });
  void refresh();
  return section('备份与恢复', h('div', { class: 'ops-form' }, save, label('治理日志相对路径', governance)), result, list);
}

export async function maintenance(root, { instance, endpoint, signal }) {
  root.append(h('h1', { text: '运维' }), processPanel(endpoint, signal));
  if (instance.kind === 'agent') {
    const config = h('div', {}, empty('正在读取配置…'));
    root.append(section('智能体配置', config), logsPanel(endpoint, signal));
    void configPanel(config, endpoint, signal);
  }
  root.append(backupPanel(endpoint, signal));
}
