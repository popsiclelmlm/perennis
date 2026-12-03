import { api, button, chart, details, empty, errorText, h, json, localTime, percent, route, section, table } from './client.js';

export async function selfPage(root, { instance, endpoint, signal }) {
  const [data, calibration, code] = await Promise.all(['self', 'calibration', 'code-map'].map((name) => api(endpoint(name), { signal })));
  const { identity, capabilities, learning, failureModes, notes, staleNotes } = data;
  const explanation = h('div', {}, empty('选择工具或模块查看源码片段'));
  const snippet = (file, line) => button(`${file}:${line}`, async () => {
    try {
      const source = await api(`${endpoint('code-map')}?${new URLSearchParams({ file, line })}`, { signal });
      explanation.replaceChildren(h('p', { text: `${source.file} · 第 ${source.start} 行起` }), json(source.text));
      explanation.scrollIntoView({ block: 'nearest' });
    } catch (error) { explanation.replaceChildren(errorText(error)); }
  });
  const capability = (category, title) => {
    const rows = capabilities.registered.filter((tool) => tool.category === category);
    return section(title, rows.length ? rows.map((tool) => details(tool.tool, h('p', { text:
      `成功率 ${percent(tool.successRate)} · 最近结果 ${tool.last?.status ?? '—'} · 依据 ${tool.rule ?? '—'}` }))) : empty());
  };
  const modules = new Map();
  for (const module of code.modules) {
    const group = module.file.split('/').slice(0, 2).join('/');
    if (!modules.has(group)) modules.set(group, []);
    modules.get(group).push(module);
  }
  const moduleTree = details('模块与导出', h('div', {}, [...modules].map(([name, items]) => {
    const rows = items.map((item) => [item.file.endsWith('.ts') ? snippet(item.file, 1) : item.file, item.exports.join(' · ')]);
    return details(name, table(['模块', '导出符号'], rows));
  })));
  root.append(h('h1', { text: '自我认知' }),
    section('身份', table(['项目', '内容'], [['身份 ID', identity.identity], ['首次启动', localTime(identity.firstStartedAt)],
      ['轮数', identity.episodes], ['版本', identity.codeVersion], ['档位 / 沙箱', `${identity.stage} / ${identity.sandbox}`],
      ['组成', [identity.model, ...identity.packages].join(' · ')]])),
    h('h2', { text: '能力地图' }),
    ...(data.inventoryRecorded ? [] : [empty('暂无工具注册记录。智能体下次启动后可查看完整工具清单。')]),
    h('div', { class: 'ops-grid' }, capability('allowed', '会'), capability('approval', '要批准'), capability('denied', '有工具但不让做'),
      section('不会', capabilities.missing.length ? h('ul', {}, capabilities.missing.map((item) => h('li', { text: item.need }))) : empty())),
    section('学习议程', table(['需求', '状态 / 路径', '提及', '动机', '探查', '学会证据'], learning.map((item) => [
      item.need, `${item.status} / ${item.route}`, item.mentions, h('div', {}, item.motivations.map((id) =>
        h('p', {}, h('a', { href: `${route(instance.id, 'events')}?q=${encodeURIComponent(id)}`, text: id })))), item.probe ? json(item.probe) : null,
      item.evidenceId ? h('a', { href: `${route(instance.id, 'events')}?q=${encodeURIComponent(item.evidenceId)}`, text: item.evidenceId }) : null,
    ]), '暂无学习议程')),
    section('校准', h('p', { text: `Brier ${calibration.brier?.toFixed(4) ?? '—'} · ${calibration.samples} 个样本` }),
      h('div', { class: 'ops-grid' },
        section('逐轮 Brier', chart('逐轮 Brier', calibration.series.map((item, index) =>
          [index / Math.max(1, calibration.series.length - 1), item.brier]))),
        section('置信度与实际成功率', chart('十档置信度校准', calibration.bins.filter((bin) => bin.samples)
          .map((bin) => [bin.meanConfidence, bin.successRate]), { diagonal: true }))),
      table(['置信度区间', '样本', '平均置信度', '成功率'], calibration.bins.map((bin) =>
        [`${percent(bin.lower)}–${percent(bin.upper)}`, bin.samples, percent(bin.meanConfidence), percent(bin.successRate)]))),
    section('最近失败模式', table(['事件', '工具', '原因', '次数'], failureModes.map((row) => [row.type, row.tool, row.reason, row.count]), '暂无失败')),
    section('代码地图', explanation,
      details('工具实现位置', table(['工具', '实现'], Object.entries(code.tools).sort().map(([name, { file, line }]) => [name, snippet(file, line)]))),
      moduleTree),
    section('自我说明', notes.length || staleNotes.length ? [
      notes.map((note) => details(`${note.module} · 有效`, json(note.explanations))),
      staleNotes.map((name) => h('p', { text: `${name} · 作废` })),
    ].flat() : empty('暂无自我说明')));
}
