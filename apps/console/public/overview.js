import { api, button, empty, errorText, h, label, localTime, post, route, section } from './client.js';
import { replyCursor } from './agent-dialogue.js';

const names = { gateway: '模型网关', quota: 'Grok 七天额度', search: '搜索隧道', docker: 'Docker' };
const healthLabels = { ok: '正常', warning: '告警', unconfigured: '未配置' };
const kinds = { runtime: '常驻运行时', agent: '自主智能体', sdk: 'SDK 宿主' };
const phases = { 'run.started': '运行已开始', 'app.episode.started': '规划', 'app.episode.planned': '执行',
  'action.intended': '工具执行', 'action.approval_requested': '等待审批', 'app.episode.reflected': '反思完成' };
const size = (bytes) => `${(bytes / 1024 ** 2).toLocaleString('zh-CN', { maximumFractionDigits: 1 })} MiB`;

export async function overview(root, { instances, reload, signal }) {
  const dependencies = section('依赖服务', empty('正在检查…'));
  const cards = h('div', { class: 'ops-grid' });
  const result = h('div', { role: 'status' });
  const submit = h('button', { type: 'submit', text: '登记实例' });
  const form = h('form', { class: 'ops-form' },
    label('标识', h('input', { name: 'id', required: true, placeholder: 'agent' })),
    label('名称', h('input', { name: 'name', required: true })),
    label('类型', h('select', { name: 'kind' }, Object.entries(kinds).map(([value, text]) => h('option', { value, text })))),
    label('数据库相对路径', h('input', { name: 'database', required: true, placeholder: '.perennis/agent.sqlite' })),
    label('智能体配置相对路径', h('input', { name: 'agentConfig' })),
    label('现有日志目录（可选）', h('input', { name: 'logDir' })),
    label('余额配置相对路径', h('input', { name: 'balancesConfig' })),
    label('档位', h('select', { name: 'stage' }, ['', 's1', 's2', 's3'].map((value) => h('option', { value, text: value.toUpperCase() || '默认' })))),
    submit);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    submit.disabled = true;
    try {
      await post('/api/instances', Object.fromEntries([...new FormData(form)].filter(([, value]) => value)));
      reload();
    } catch (error) { result.replaceChildren(errorText(error)); }
    finally { submit.disabled = false; }
  });
  root.append(h('h1', { text: '总览' }), dependencies, h('h2', { text: '实例' }), cards,
    section('登记实例', form, result));
  if (!instances.length) cards.append(empty('还没有登记实例'));
  const refreshHealth = () => api('/api/health', { signal }).then(({ dependencies: rows, disk }) => {
      dependencies.lastChild.replaceWith(h('ul', { class: 'ops-health' },
        rows.map(({ name, status, detail }) => h('li', { 'data-status': status }, h('strong', { text: names[name] }),
          h('span', { text: healthLabels[status] }), detail ? h('small', { text: detail }) : null)),
        h('li', {}, h('strong', { text: '磁盘可用' }), size(disk.availableBytes))));
    }).catch((error) => { if (!signal.aborted) dependencies.lastChild.replaceWith(errorText(error)); });
  const refreshCards = instances.map((instance) => {
      const content = h('div', {}, empty('正在读取…'));
      const remove = button('移出列表', async () => {
        if (!confirm(`移出「${instance.name}」后，原数据库仍保留。确定移出？`)) return;
        try { await post('/api/instances', { action: 'remove', id: instance.id, confirmed: true }); reload(); }
        catch (error) { content.append(errorText(error)); }
      });
      cards.append(section(instance.name, h('p', { class: 'ops-muted', text: `${kinds[instance.kind]} · ${instance.database}` }), content,
        h('div', { class: 'ops-actions' }, h('a', { href: route(instance.id, instance.kind === 'runtime' ? 'runtime' : instance.kind === 'agent' ? 'story' : 'events'), text: '打开实例' }), remove)));
      return async () => {
        try {
          const query = instance.kind === 'agent' ? `?replyAfter=${replyCursor(instance)}` : '';
          const data = await api(`/api/i/${instance.id}/overview${query}`, { signal });
        const { status, budget, resourceBudget, activity, health, bytes, now, unreadReplies } = data;
        content.replaceChildren(h('div', {},
          now ? h('p', {}, h('strong', { text: '此刻　' }), now.headline, now.lastTool ? ` · 最近工具 ${now.lastTool}` : '',
            now.state === 'waiting' && now.nextAt !== null ? ` · 下轮预计 ${localTime(now.nextAt)}` : '') : null,
          now ? h('p', { class: 'ops-muted' }, '最近一轮　', now.recent
            ? h('a', { href: route(instance.id, 'episodes', now.recent.runId), text: now.recent.headline }) : '暂无轮次') : null,
          h('p', { text: status ? `${status.id} · ${status.runtimeOnline ? '在线' : '离线'} · ${status.lifecycle} / ${status.mode}` : '宿主未注册生命周期' }),
          h('p', { class: 'ops-muted', text: `最后心跳 ${localTime(status?.lastHeartbeatAt)} · 数据库 ${size(bytes)}` }),
          budget ? h('p', {}, `今日预算 ${budget.usedToday} / ${budget.daily || '不限'} `,
            budget.daily ? h('progress', { value: budget.usedToday, max: budget.daily, 'aria-label': '今日预算' }) : null) : null,
          ...(resourceBudget ? Object.entries(resourceBudget.limits).map(([unit, limit]) => {
            const used = resourceBudget.spent[unit] ?? 0;
            return h('p', {}, `今日 ${unit} ${used} / ${limit} `,
              Number(limit) > 0 ? h('progress', { value: used, max: limit, 'aria-label': `今日 ${unit} 预算` }) : null);
          }) : []),
          ...(now ? [] : Array.isArray(activity?.current) && activity.current.length ? activity.current.map((run) =>
            h('p', { text: `${phases[run.phase] ?? run.phase} · ${run.tokens} tokens` }))
            : activity?.current && !Array.isArray(activity.current) ? [h('p', { text: activity.current.subject || '正在思考' })] : [empty('当前没有运行')]),
          unreadReplies ? h('p', {}, h('a', { href: route(instance.id, 'dialogue'), text: `${unreadReplies} 条未读回复` })) : null,
          activity.pendingApprovals ? h('p', { class: 'ops-error', text: `${activity.pendingApprovals} 项待审批` }) : null,
          ...(now ? now.alerts.headline ? [h('p', { class: 'ops-error', text: now.alerts.headline })] : []
            : (activity.alerts ?? health?.failures ?? []).map((item) => h('p', { class: 'ops-error', text: item.text ?? item.type })))));
        } catch (error) { if (!signal.aborted) content.replaceChildren(errorText(error)); }
      };
  });
  const refresh = () => Promise.all(refreshCards.map((read) => read()));
  const cardsTimer = setInterval(refresh, 3000);
  const healthTimer = setInterval(refreshHealth, 15_000);
  signal.addEventListener('abort', () => { clearInterval(cardsTimer); clearInterval(healthTimer); }, { once: true });
  await Promise.all([refreshHealth(), refresh()]);
}
