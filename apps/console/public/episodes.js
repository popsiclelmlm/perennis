import { api, bindForm, button, details, empty, errorText, h, json, label, localTime, outcome, percent, route, section, table } from './client.js';

const statusText = { reflected: '已反思', invalid_plan: '计划无效', invalid_reflection: '反思无效', aborted: '已中止',
  failed: '失败', interrupted: '已中断', running: '运行中', no_goal: '无目标' };

function note(title, text) {
  return h('p', {}, h('strong', { text: `${title}　` }), text ?? '—');
}

async function episode(root, { instance, endpoint, parts, signal }) {
  const item = await api(endpoint(`episodes/${encodeURIComponent(parts[0])}`), { signal });
  const { summary, plan, reflection, invalidPlan, invalidReflection, overruled } = item;
  const raw = h('div', { role: 'status' });
  const copy = button('复制原始事件', async () => {
    try { await navigator.clipboard.writeText(JSON.stringify(item.events, null, 2)); raw.textContent = '已复制'; }
    catch (error) { raw.replaceChildren(errorText(error)); }
  });
  root.append(h('a', { href: route(instance.id, 'episodes'), text: '返回轮次' }),
    h('h1', { text: `轮次 · ${statusText[summary.status] ?? summary.status}` }),
    ...(item.narrative ? [h('p', { text: item.narrative.headline })] : []),
    h('p', { class: 'ops-muted', text: `${summary.runId} · ${localTime(summary.startedAt)} · ${summary.durationMs ?? '—'} 毫秒` }),
    section('规划', plan ? h('div', {}, note('理由', plan.rationale),
      h('ol', {}, plan.steps.map(({ tool, purpose }) => h('li', {}, h('code', { text: tool }), ' ', purpose))),
      note('预测结果', plan.prediction.outcome), note('判定标准', plan.prediction.successCriteria),
      note('置信度', percent(plan.prediction.confidence)), note('预期收入', plan.prediction.expectedProgressUsd))
      : invalidPlan ? h('div', {}, note('错误', invalidPlan.error), json(invalidPlan.excerpt)) : empty('暂无计划')),
    section('执行', item.tools.length ? item.tools.map((call) => {
      const body = h('div', {}, note('耗时', call.durationMs == null ? null : `${call.durationMs} 毫秒`),
        call.events.map((event) => details(`#${event.seq} ${event.type}${event.payload.code ? ` · ${event.payload.code}` : ''}`, json(event.payload))),
        call.ledger.map((event) => details(`#${event.seq} ${event.type}`, json(event.payload))));
      for (const event of call.events) {
        const { result } = event.payload;
        if (!result?.sha256 || call.tool !== 'web.fetch') continue;
        const source = h('div');
        body.append(note('网页地址', result.url), note('快照哈希', result.sha256), button('展开快照', async () => {
          try { source.replaceChildren(json((await api(endpoint(`snapshots/${result.sha256}`), { signal })).text)); }
          catch (error) { source.replaceChildren(errorText(error)); }
        }), source);
      }
      return details(`${call.tool} · ${call.callId}`, body);
    }) : empty('本轮没有工具调用')),
    section('反思', reflection ? h('div', {}, note('结果', outcome(reflection.succeeded)), note('预测误差', reflection.predictionError),
      note('经验', reflection.lesson), note('策略更新', [reflection.strategyUpdate, reflection.strategyNote].filter(Boolean).join(' · ')),
      h('ul', {}, reflection.capabilityGaps.map((gap) => h('li', { text: `${gap.need} · ${gap.why}` }))),
      overruled ? h('div', { class: 'ops-grid' }, section('模型说法', note('报告结果', outcome(overruled.reported))),
        section('代码判定', note('实际结果', outcome(overruled.actual)), note('判定标准', overruled.successCriteria))) : null)
      : invalidReflection ? h('div', {}, note('错误', invalidReflection.error), json(invalidReflection.excerpt)) : empty('暂无反思')),
    section('模型调用', table(['模型', '开始', '输入', '缓存', '输出', '耗时（毫秒）', '状态'], item.model.map((call) =>
      [call.model, localTime(call.dispatchedAt ?? call.reportedAt), call.inputTokens, call.cacheReadTokens, call.outputTokens, call.durationMs, call.status]))),
    section('原始事件', copy, raw, json(item.events)));
}

export async function episodes(root, context) {
  if (context.parts.length) return episode(root, context);
  const { instance, endpoint, signal } = context;
  const fragment = new URLSearchParams(location.hash.split('?')[1] ?? '');
  const controls = h('form', { class: 'ops-form' },
    label('状态', h('select', { name: 'status' }, h('option', { value: '', text: '全部' }), Object.entries(statusText).map(([value, text]) =>
      h('option', { value, text, selected: fragment.get('status') === value })))),
    label('策略', h('input', { name: 'strategy', value: fragment.get('strategy') })),
    label('起始时间', h('input', { name: 'after', type: 'datetime-local' })),
    label('结束时间', h('input', { name: 'before', type: 'datetime-local' })),
    h('label', {}, h('input', { type: 'checkbox', name: 'failures', value: '1' }), '只看失败'),
    h('button', { type: 'submit', text: '筛选' }));
  const result = h('div', { role: 'status' });
  const content = h('div', {}, empty('正在读取轮次…'));
  async function read(filters) {
    const search = new URLSearchParams(Object.entries(filters).filter(([, value]) => value).map(([key, value]) =>
      [key, key === 'after' || key === 'before' ? String(new Date(value).getTime()) : value]));
    const items = await api(`${endpoint('episodes')}?${search}`, { signal });
    content.replaceChildren(table(['开始时间', '白话动态', '耗时（毫秒）', '状态', '策略', '置信度', '结果', '模型 / token', '工具 成功 / 失败 / 拒绝', '版本'],
      items.map((row) => [h('a', { href: route(instance.id, 'episodes', row.runId), text: localTime(row.startedAt) }),
        h('span', { class: 'ops-episode-headline', text: row.headline ?? '—' }), row.durationMs, statusText[row.status] ?? row.status, row.strategy, percent(row.confidence),
        `${outcome(row.succeeded)}${row.overruled ? ' · 被推翻' : ''}`, `${row.modelCalls} / ${row.tokens}`,
        `${row.tools.completed} / ${row.tools.failed} / ${row.tools.denied}`, row.codeVersion?.slice(0, 12)]), '没有匹配的轮次'));
  }
  root.append(h('h1', { text: '轮次' }), section('轮次记录', controls, result, content));
  bindForm(controls, result, read);
  try { await read(Object.fromEntries(new FormData(controls))); } catch (error) { content.replaceChildren(errorText(error)); }
}
