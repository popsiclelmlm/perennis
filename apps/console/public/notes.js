import { api, button, empty, errorText, h, json, route, section } from './client.js';

// 只生成文本节点，不解释 HTML，也不加载文档里的远程资源。
function inline(text) {
  return text.split(/(`[^`]+`|\*\*[^*]+\*\*)/).map((part) =>
    part.startsWith('`') && part.endsWith('`') ? h('code', { text: part.slice(1, -1) })
      : part.startsWith('**') && part.endsWith('**') ? h('strong', { text: part.slice(2, -2) }) : part);
}

function markdown(text) {
  const blocks = [];
  for (const [index, part] of text.split(/^```[^\n]*$/m).entries()) {
    if (index % 2) { blocks.push(json(part.trim())); continue; }
    let list;
    for (const line of part.split('\n')) {
      const heading = /^(#{1,4})\s+(.*)$/.exec(line);
      const item = /^\s*[-*]\s+(.*)$/.exec(line);
      if (item) {
        if (!list) { list = h('ul'); blocks.push(list); }
        list.append(h('li', {}, inline(item[1])));
        continue;
      }
      list = undefined;
      if (heading) blocks.push(h(`h${Math.min(6, heading[1].length + 1)}`, {}, inline(heading[2])));
      else if (line.trim()) blocks.push(h('p', {}, inline(line)));
    }
  }
  return h('div', { class: 'ops-markdown' }, blocks);
}

export async function notesPage(root, { instance, endpoint, parts, signal }) {
  root.append(h('h1', { text: '笔记与工作目录' }));
  if (!parts.length) {
    const { notes, files } = await api(endpoint('notes'), { signal });
    const links = (list, prefix = '') => list.length ? h('ul', {}, list.map((path) =>
      h('li', {}, h('a', { href: route(instance.id, 'notes', prefix + path), text: path })))) : empty('暂无文件');
    root.append(section('笔记', links(notes, 'notes/')), section('工作目录', links(files)));
    return;
  }
  const { path, text } = await api(endpoint(`notes/${encodeURIComponent(parts[0])}`), { signal });
  const heading = h('a', { href: route(instance.id, 'notes'), text: '返回文件列表' });
  let note;
  try { note = JSON.parse(text); } catch { /* 普通 Markdown 直接呈现。 */ }
  const claims = typeof note?.text === 'string' && Array.isArray(note.claims) ? note.claims : [];
  root.append(heading, section(path, claims.length ? markdown(note.text) : path.endsWith('.md') ? markdown(text) : json(text)));
  for (const claim of claims) {
    const content = h('div');
    const controls = h('div', { class: 'ops-actions' });
    for (const cite of claim.citations ?? []) {
      if (!/^[0-9a-f]{64}$/.test(cite.sha256 ?? '')) continue;
      controls.append(button(`快照 ${cite.sha256.slice(0, 12)}`, async () => {
        try {
          const snapshot = await api(endpoint(`snapshots/${cite.sha256}`), { signal });
          const at = snapshot.text.indexOf(cite.quote);
          content.replaceChildren(at < 0 ? json(snapshot.text) : h('pre', { class: 'ops-code' }, snapshot.text.slice(0, at),
            h('mark', { text: cite.quote }), snapshot.text.slice(at + cite.quote.length)));
          content.querySelector('mark')?.scrollIntoView({ block: 'nearest' });
        } catch (error) { content.replaceChildren(errorText(error)); }
      }));
    }
    root.append(section(claim.text, controls, content));
  }
}
