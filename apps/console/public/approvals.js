import { api, bindForm, button, details, empty, errorText, h, json, label, localTime, post, route, section, table } from './client.js';

const statuses = { 'action.approved': '已批准', 'action.rejected': '已拒绝', 'action.approval_expired': '已过期', 'action.approval_cancelled': '已取消' };

export async function approvals(root, { instance, endpoint, signal, reload }) {
  const { pending, history, accounts, credentialReferences } = await api(endpoint('approvals'), { signal });
  const rows = pending.map((request) => {
    const result = h('div', { role: 'status' });
    const input = h('textarea', { rows: 2, maxlength: 2000, placeholder: '批准备注可选，拒绝原因必填' });
    const action = (kind) => async () => {
      const text = input.value.trim();
      if (kind === 'reject' && !text) {
        result.replaceChildren(errorText(new Error('拒绝审批必须填写原因')));
        return;
      }
      if (kind === 'reject' && !confirm('拒绝后本次工具调用不会执行。确定拒绝？')) return;
      const controls = [approve, reject];
      for (const control of controls) control.disabled = true;
      try {
        await post(endpoint(`approvals/${request.callId}`), kind === 'reject' ? { action: kind, reason: text, confirmed: true }
          : { action: kind, note: text || undefined });
        reload();
      } catch (error) {
        result.replaceChildren(errorText(error));
        for (const control of controls) control.disabled = false;
      }
    };
    const approve = button('批准', action('approve'));
    const reject = button('拒绝', action('reject'));
    return section(request.tool, h('p', { text: `风险 ${request.risk} · 截止 ${localTime(request.expiresAt)}` }),
      h('p', { text: request.rationale }), request.runId ? h('a', {
        href: instance.kind === 'agent' ? route(instance.id, 'episodes', request.runId)
          : `${route(instance.id, 'events')}?run=${encodeURIComponent(request.runId)}`, text: `所属运行 ${request.runId}`,
      }) : null, details('参数', json(request.args)), label('说明', input), h('div', { class: 'ops-actions' }, approve, reject), result);
  });
  const accountRows = accounts.map((request) => {
    const result = h('div', { role: 'status' });
    const form = h('form', { class: 'ops-form' }, label('凭据引用名', h('select', { name: 'credentialRef', required: true },
      h('option', { value: '', text: '请选择' }), credentialReferences.map((name) => h('option', { value: name, text: name })))),
    h('button', { type: 'submit', disabled: !credentialReferences.length, text: '已手动开通' }));
    bindForm(form, result, async ({ credentialRef }) => {
      if (!confirm(`将为此申请登记凭据引用「${credentialRef}」。确定？`)) return;
      await post(endpoint(`accounts/${request.requestId}/fulfill`), { credentialRef, confirmed: true });
      reload();
    });
    return section(request.platform, h('p', { text: `用户名 ${request.username}` }), h('p', { text: request.purpose }),
      credentialReferences.length ? null : empty('暂未配置凭据引用'), form, result);
  });
  root.append(h('h1', { text: '审批' }), h('h2', { text: `待审批 · ${pending.length}` }), rows.length ? h('div', { class: 'ops-grid' }, rows) : empty('没有待审批事项'),
    section('审批历史', table(['时间', '工具', '结果', '说明'], history.map(({ request, type, timestamp, decision }) =>
      [localTime(timestamp), request.tool, statuses[type] ?? type, decision.reason ?? decision.note]), '暂无审批历史')),
    ...(instance.kind === 'agent' ? [section('账号申请', accountRows.length ? accountRows : empty('暂无待开通的账号'))] : []));
}
