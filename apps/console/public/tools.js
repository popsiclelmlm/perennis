import { api, bindForm, button, details, empty, errorText, h, json, label, post, section, table } from './client.js';

const decisions = { allow: '放行', approval: '需审批', deny: '拒绝' };
const outcomes = { 'action.completed': '成功', 'action.failed': '失败', 'action.denied': '拒绝', 'action.indeterminate': '结果未知' };

export async function toolsPage(root, { endpoint, signal, reload }) {
  const [inventory, policy] = await Promise.all(['tools', 'policy'].map((resource) => api(endpoint(resource), { signal })
    .catch((error) => ({ error }))));
  const result = h('div', { role: 'status' });
  root.append(h('h1', { text: '工具与策略' }));
  if (policy.error) root.append(section('策略文件', errorText(policy.error)));
  else {
    const schema = h('div');
    const text = h('textarea', { name: 'text', rows: 16, readonly: !policy.editable, spellcheck: 'false', class: 'ops-editor' }, policy.text);
    const form = h('form', {}, policy.text === null ? empty('策略文件无效，检查结果可帮助在终端修复。') : label('策略 JSON', text),
      h('div', { class: 'ops-actions' }, button('检查', async () => {
        try {
          const checked = await post(endpoint('policy/check'), policy.text === null ? {} : { text: text.value });
          result.replaceChildren(h('p', { text: checked.ok ? '策略校验通过' : '策略校验失败' }), json(checked));
        } catch (error) { result.replaceChildren(errorText(error)); }
      }), button('查看 JSON Schema', async () => {
        try { schema.replaceChildren(json(await api(endpoint('policy/schema'), { signal }))); }
        catch (error) { schema.replaceChildren(errorText(error)); }
      }), policy.editable ? h('button', { type: 'submit', text: '保存策略' }) : null));
    bindForm(form, result, async ({ text }) => {
      if (!confirm('保存前将校验并备份旧策略。常驻进程重启后生效。确定保存？')) return;
      const saved = await post(endpoint('policy'), { text, sha256: policy.sha256, confirmed: true });
      result.replaceChildren(h('p', { text: `已保存 · 备份 ${saved.backup} · 重启后生效` }), button('重新读取', reload));
      form.querySelector('button[type="submit"]').disabled = true;
    });
    root.append(section('策略文件', h('p', { text: `${policy.stage.toUpperCase()} · ${policy.file} · ${policy.editable ? '可编辑预算和上限' : '只读'}` }),
      h('p', { class: 'ops-muted', text: `SHA-256 ${policy.sha256 ?? '—'}` }), form, result, schema));
  }
  if (inventory.error) root.append(section('已注册工具', errorText(inventory.error)));
  else root.append(section('已注册工具',
    inventory.inventoryRecorded ? null : empty('暂无工具注册记录。智能体下次启动后将记录工具。'),
    table(['工具', '参数', '声明风险', '策略判定', '上限 / 预留'], inventory.tools.map((tool) => [
      h('div', {}, h('strong', { text: tool.name }), h('p', { text: tool.description })),
      details('参数结构', json(tool.parameters)), tool.risk, details(decisions[tool.explanation.decision], json(tool.explanation)),
      `${tool.explanation.rule?.value.maxPerHour ?? '—'}/小时 · ${JSON.stringify(tool.explanation.rule?.value.reserve ?? tool.reserve ?? { units: 1 })}`,
    ]), '没有可显示的工具')),
    section('最近 24 小时调用', table(['工具', '结果', '错误码或原因', '次数'], inventory.statistics.map((row) =>
      [row.tool, outcomes[row.type] ?? row.type, row.reason, row.count]), '没有工具调用')));
}
