import { api, button, chart, details, empty, errorText, h, json, localTime, post, section, table } from './client.js';

const counts = (row) => [row.requests, row.input_tokens, row.cache_read_tokens, row.output_tokens];
const columns = ['时段（UTC）', '模型', '能力', '调用数', '输入', '缓存', '输出'];

function historyChart(items) {
  const points = items.filter((item) => item.entry === 'observation' && Number.isFinite(Number(item.amount))).reverse();
  const numbers = points.map((item) => Number(item.amount));
  const start = Date.parse(points[0]?.observedAt ?? '');
  const end = Date.parse(points.at(-1)?.observedAt ?? '');
  return chart('余额历史', numbers.map((amount, index) => [(Date.parse(points[index].observedAt) - start) / (end - start || 1), amount]),
    { min: Math.min(...numbers), max: Math.max(...numbers) });
}

export async function usagePage(root, { endpoint, signal }) {
  root.append(h('h1', { text: '用量与余额' }));
  const results = await Promise.allSettled(['usage', 'balances'].map((resource) => api(endpoint(resource), { signal })));
  const [usage, balances] = results;
  if (usage.status === 'rejected') root.append(section('用量', errorText(usage.reason)));
  else {
    const value = usage.value;
    const budget = value.budget;
    const budgetRows = budget?.limits ? Object.entries(budget.limits).map(([unit, limit]) => [unit, budget.spent[unit] ?? 0, limit])
      : budget ? [['单位', budget.usedToday, budget.daily || '不限']] : [];
    root.append(section('今日预算', table(['维度', '已消费', '上限'], budgetRows, '暂无宿主预算')),
      section('模型用量', h('p', { text: `近 30 天已计价费用 ${value.totalCostUsd} USD · 未计价请求 ${value.unpricedRequests}` }),
        value.unresolvedDispatches ? json(value.unresolvedDispatches) : null,
        details('按日分组', table(columns, value.daily.map((row) => [row.period, row.model, row.capability, ...counts(row)]), '暂无用量')),
        details('今日按小时分组', table(columns, value.hourly.map((row) => [row.period, row.model, row.capability, ...counts(row)]), '暂无用量'))));
  }
  if (balances.status === 'rejected') { root.append(section('余额', errorText(balances.reason))); return; }
  const balanceContent = h('div');
  const result = h('div', { role: 'status' });
  const render = ({ accounts, configured }) => {
    fetchButton.disabled = !configured;
    balanceContent.replaceChildren(...(accounts.length ? accounts.map((account) => section(account.name || account.id,
      table(['类别', '余额', '更新时间', '阈值', '历史'], account.balances.map((row) => {
        const output = h('div');
        const load = button('查看历史', async () => {
          try {
            const items = await api(`${endpoint('balances')}?${new URLSearchParams({ account: account.id, kind: row.kind })}`, { signal });
            output.replaceChildren(historyChart(items), table(['时间', '金额', '来源'], items.map((item) =>
              [localTime(item.observedAt), `${item.amount} ${item.unit}`, item.source])));
          } catch (error) { output.replaceChildren(errorText(error)); }
        });
        return [row.kind, `${row.amount ?? '—'} ${row.unit ?? ''}`, localTime(row.observedAt),
          row.low ? h('span', { class: 'ops-error', text: `低于 ${row.below}` }) : row.below, h('div', {}, load, output)];
      }), '该账户暂无余额'))) : [empty('没有余额账户')]));
  };
  const fetchButton = button('立即拉取余额', async () => {
    fetchButton.disabled = true;
    try {
      const data = await post(endpoint('balances/fetch'));
      result.replaceChildren(h('p', { text: `已记录 ${data.recorded.length} 条余额 · ${data.failed.length} 个来源失败` }),
        data.failed.length ? json(data.failed) : null);
      render(await api(endpoint('balances'), { signal }));
    } catch (error) {
      result.replaceChildren(errorText(error));
      fetchButton.disabled = false;
    }
  });
  render(balances.value);
  root.append(section('余额', fetchButton, balances.value.configured ? null : empty('尚未配置余额来源'), result, balanceContent));
}
