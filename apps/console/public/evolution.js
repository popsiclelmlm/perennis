import { api, details, empty, h, localTime, percent, route, section, table } from './client.js';

const progress = { proposed: '已提出', awaiting: '等待批准', rejected: '已拒绝', merged: '已合入' };
const result = { failed: '失败', passed: '通过', not_required: '无需审批', awaiting: '待批准', unrecorded: '无记录' };
const gate = {
  motivation: '动机', clean_apply: '干净应用', patch_paths: '改动路径', pnpm_check: '离线检查',
  a_line_hash: 'A 线报告哈希', operator_approval: '受保护路径审批', cassette_regression: '录制回放回归',
  daily_limit: '每日合入上限', patch_integrity: '补丁完整性', base_version: '基线版本',
};

export async function evolution(root, { instance, endpoint, signal }) {
  const { proposals, versions, comparison } = await api(endpoint('evolution'), { signal });
  const health = (value) => value == null ? '待检查' : value ? '健康' : '未通过';
  root.append(h('h1', { text: '进化' }),
    section('补丁提案', proposals.length ? proposals.map((row) => {
      const { proposal } = row;
      return details(`${proposal.title} · ${progress[row.status]} · ${localTime(row.at)}`, h('div', {},
        h('p', {}, '动机 ', h('a', { href: `${route(instance.id, 'events')}?q=${encodeURIComponent(proposal.motivation)}`, text: proposal.motivation })),
        h('p', { text: `预期效果　${proposal.expectedEffect}` }), h('p', { text: `回滚方案　${proposal.rollbackPlan}` }),
        h('p', { text: `改动文件　${proposal.paths.join(' · ')}` }), row.reason ? h('p', { class: 'ops-error', text: row.reason }) : null,
        row.approval ? h('a', { href: route(instance.id, 'approvals'), text: `审批记录 ${row.approval}` }) : null,
        table(['门禁', '结果'], row.gates.map((check) => [gate[check.name], result[check.status]]))));
    }) : empty('暂无补丁提案')),
    section('合入与版本健康', table(['合入时间', '来源补丁', '旧版本', '新版本', '健康', '回滚'], versions.map((row) => [
      localTime(row.at), row.proposalId, row.from, row.to, health(row.health),
      row.rolledBack ? `已回滚 · 旧版本 ${health(row.rollbackHealthy)}` : '无回滚记录',
    ]), '暂无合入版本')),
    section('按版本对比', table(['版本', '轮数', 'token', '进度 USD', '每千 token 进度', 'Brier', '失败率', '拒绝率'], comparison.map((row) => [
      row.codeVersion, row.episodes, row.tokens, row.progressUsd, row.progressPerKToken?.toFixed(4), row.brier?.toFixed(4),
      percent(row.failureRate), percent(row.deniedRate),
    ]), '暂无版本样本')));
}
