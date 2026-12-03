import { api, bindForm, button, empty, errorText, h, label, localTime, post, section, table } from './client.js';

export async function goalPage(root, { endpoint, signal, reload }) {
  const { goal, progress, ledger, pendingIncome } = await api(endpoint('goal'), { signal });
  const result = h('div', { role: 'status' });
  const goalForm = h('form', { class: 'ops-form' },
    label('目标描述', h('textarea', { name: 'statement', required: true, maxlength: 2000, rows: 3 }, goal?.statement)),
    label('目标金额', h('input', { name: 'target', required: true, value: goal?.target ?? '', inputmode: 'decimal' })),
    label('账户', h('input', { name: 'account', required: true, value: goal?.metric.account ?? 'agent-income' })),
    label('单位类别', h('input', { name: 'kind', required: true, value: goal?.metric.kind ?? 'usd' })),
    label('截止时间', h('input', { name: 'deadline', value: goal?.deadline ?? '', placeholder: 'ISO 8601（可选）' })),
    h('label', {}, h('input', { name: 'net', type: 'checkbox', checked: goal?.metric.net ?? true }), '扣除支出'),
    h('button', { type: 'submit', text: goal ? '保存或更换目标' : '设置目标' }));
  bindForm(goalForm, result, async ({ statement, target, account, kind, deadline, net }) => {
    if (!confirm(goal ? '修改指标或描述会关闭原目标并新建目标。确定保存？' : '确定设置此目标？')) return;
    await post(endpoint('goal'), { action: 'set', goal: { statement, target, metric: { type: 'balance', account, kind, net: Boolean(net) },
      ...(deadline ? { deadline } : {}) }, confirmed: true });
    reload();
  });
  root.append(h('h1', { text: '目标与进度' }), section('当前目标', goal ? h('div', {},
    h('p', { text: goal.statement }),
    h('p', { text: `进度 ${progress.amount} / ${goal.target} · 收入 ${progress.income} · 支出 ${progress.spend} · 截止 ${localTime(goal.deadline)}` }),
    h('progress', { value: Math.max(0, Math.min(1, Number(progress.amount) / Number(goal.target))), max: 1, 'aria-label': '目标进度' }))
    : empty('尚未设置目标')), section('账户流水', table(['时间', '账户', '类型', '金额', '备注'],
    ledger.map((item) => [localTime(item.observedAt), item.account, item.entry, `${item.amount} ${item.unit}`, item.note]), '暂无收入或支出')),
    section('待确认收入', pendingIncome.length ? pendingIncome.map((claim) => {
      const confirmation = h('div', { role: 'status' });
      const confirmIncome = button('确认入账', async () => {
        if (!confirm(`确认将申报金额 ${claim.amount} USD 记入收入账本？`)) return;
        confirmIncome.disabled = true;
        try {
          await post(endpoint(`income/${claim.claimId}/confirm`), { confirmed: true });
          reload();
        } catch (error) { confirmation.replaceChildren(errorText(error)); confirmIncome.disabled = false; }
      });
      return h('div', {}, h('p', { text: `${localTime(claim.at)} · ${claim.amount} USD · ${claim.note}` }), confirmIncome, confirmation);
    }) : empty('没有待确认的收入')),
    section('目标设置', goalForm, result));
  if (goal) {
    const form = h('form', { class: 'ops-actions' }, label('关闭原因', h('select', { name: 'reason' },
      h('option', { value: 'achieved', text: '已达成' }), h('option', { value: 'abandoned', text: '已放弃' }))),
    h('button', { type: 'submit', class: 'danger', text: '关闭目标' }));
    bindForm(form, result, async ({ reason }) => {
      if (!confirm('关闭后智能体将不再围绕当前目标执行轮次。确定关闭？')) return;
      await post(endpoint('goal'), { action: 'close', reason, confirmed: true });
      reload();
    });
    result.before(form);
  }
}
