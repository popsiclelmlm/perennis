import { api, button, details, download, empty, errorText, fetchApi, h, json, label, localTime, post, section } from './client.js';

export async function events(root, { endpoint, signal }) {
  const type = h('select', { name: 'type' }, ['', 'app', 'action', 'model', 'run', 'resource', 'life'].map((name) =>
    h('option', { value: name ? `${name}.` : '', text: name || '全部' })));
  const correlation = h('input', { name: 'correlation', type: 'search' });
  const after = h('input', { name: 'after', type: 'number', min: 0, step: 1, value: new URLSearchParams(location.hash.split('?')[1] ?? '').get('after') });
  const run = h('input', { name: 'run', type: 'search', value: new URLSearchParams(location.hash.split('?')[1] ?? '').get('run') });
  const q = h('input', { name: 'q', type: 'search', value: new URLSearchParams(location.hash.split('?')[1] ?? '').get('q') });
  const log = h('div', { class: 'ops-events' });
  const status = h('p', { class: 'ops-muted', role: 'status' });
  const result = h('div', { role: 'status' });
  const file = h('input', { type: 'file', accept: '.jsonl' });
  const head = h('input', { placeholder: '可选' });
  const filters = h('form', { class: 'ops-form' }, label('事件前缀', type), label('关联 ID', correlation), label('运行 ID', run),
    label('起始游标（不含）', after), label('搜索事件', q), h('button', { type: 'submit', text: '筛选' }));
  const parameters = () => ({ correlation: correlation.value, run: run.value });
  const runAction = (action) => async () => {
    result.replaceChildren();
    try { await action(); } catch (error) { result.replaceChildren(errorText(error)); }
  };
  root.append(h('h1', { text: '事件' }), section('导出与校验',
    h('div', { class: 'ops-actions' },
      button('导出 HTML 时间线', runAction(() => download(endpoint('export/timeline'), parameters(), 'timeline.html'))),
      button('导出审计', runAction(() => download(endpoint('export/audit'), {}, 'audit.jsonl')))),
    h('div', { class: 'ops-form' }, label('审计文件', file), label('预期链头', head),
      button('校验', runAction(async () => {
        if (!file.files[0]?.name.toLowerCase().endsWith('.jsonl')) throw new Error('请选择 JSONL 审计文件');
        const checked = await post('/api/audit/verify', { text: await file.files[0].text(), head: head.value || undefined });
        result.replaceChildren(h('p', { text: checked.ok ? `校验通过 · ${checked.records} 条记录` : `第 ${checked.line} 行 · ${checked.error}` }));
      }))), result), section('实时事件', filters, status, log));

  let active;
  async function refresh() {
    active?.abort();
    if (signal.aborted) return;
    active = new AbortController();
    const viewSignal = AbortSignal.any([active.signal, signal]);
    const inputs = new URLSearchParams([...new FormData(filters)].filter(([, value]) => value));
    const filtered = inputs.size > 0;
    log.replaceChildren(empty('正在读取事件…'));
    let cursor = 0;
    const add = (event) => {
      log.querySelector('.ops-empty')?.remove();
      const row = details(`#${event.seq} · ${localTime(event.timestamp)} · ${event.type}`, json(event));
      if (/heartbeat|checkpoint/.test(event.type)) row.classList.add('ops-noise');
      log.prepend(row);
      if (log.children.length > 200) log.lastChild.remove();
    };
    try {
      const page = await api(`${endpoint('events')}?${inputs}`, { signal: viewSignal });
      log.replaceChildren();
      for (const event of page.events) add(event);
      if (!log.children.length) log.append(empty('没有匹配的事件'));
      cursor = page.cursor;
      inputs.delete('after');
    } catch (error) {
      if (!viewSignal.aborted) log.replaceChildren(errorText(error));
      return;
    }
    while (!viewSignal.aborted) {
      try {
        const response = await fetchApi(`${endpoint('stream')}?after=${cursor}`, { signal: viewSignal });
        status.textContent = '已连接';
        let buffer = '';
        for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
          buffer += chunk;
          const frames = buffer.split('\n\n');
          buffer = frames.pop();
          for (const frame of frames) {
            const line = frame.split('\n').find((value) => value.startsWith('data: '));
            if (!line) continue;
            const message = JSON.parse(line.slice(6));
            if (message.kind === 'ping') cursor = Math.max(cursor, message.cursor);
            if (message.kind !== 'event') continue;
            if (filtered) {
              const next = await api(`${endpoint('events')}?${inputs}&after=${cursor}`, { signal: viewSignal });
              for (const event of next.events) add(event);
              cursor = Math.max(next.cursor, message.event.seq);
            } else {
              cursor = message.event.seq;
              add(message.event);
            }
          }
        }
        if (!viewSignal.aborted) status.textContent = '连接已断开，正在重试…';
      } catch (error) {
        if (!viewSignal.aborted) status.textContent = `连接失败，正在重试 · ${error.message}`;
      }
      if (!viewSignal.aborted) await new Promise((resolve) => setTimeout(resolve, 1500));
    }
  }
  filters.addEventListener('submit', (event) => { event.preventDefault(); refresh(); });
  void refresh();
}
