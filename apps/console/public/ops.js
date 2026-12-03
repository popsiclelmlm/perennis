import { api, empty, errorText, h, hasToken, route } from './client.js';
import { events } from './events.js';
import { overview } from './overview.js';
import { agentDialogue } from './agent-dialogue.js';
import { story } from './story.js';
import { episodes } from './episodes.js';
import { goalPage } from './goal.js';
import { notesPage } from './notes.js';
import { selfPage } from './self.js';
import { strategies } from './strategies.js';
import { approvals } from './approvals.js';
import { toolsPage } from './tools.js';
import { usagePage } from './usage.js';
import { maintenance } from './maintenance.js';
import { evolution } from './evolution.js';

const page = document.getElementById('ops-page');
const runtime = document.getElementById('runtime-page');
const links = document.getElementById('ops-links');
const pages = {
  events: ['事件', events], story: ['动态', story], dialogue: ['对话', agentDialogue], goal: ['目标与进度', goalPage], episodes: ['轮次', episodes], strategies: ['策略', strategies],
  self: ['自我认知', selfPage], notes: ['笔记与工作目录', notesPage], tools: ['工具与策略', toolsPage],
  approvals: ['审批', approvals], usage: ['用量与余额', usagePage], maintenance: ['运维', maintenance], evolution: ['进化', evolution],
};
const agentPages = ['story', 'dialogue', 'goal', 'episodes', 'strategies', 'self', 'notes', 'tools', 'approvals', 'events', 'usage', 'evolution', 'maintenance'];
let active;
let known = [];
const favicon = h('link', { rel: 'icon', type: 'image/svg+xml' });
document.head.append(favicon);

async function updatePending() {
  const counts = await Promise.all(known.filter((instance) => instance.kind !== 'runtime').map(async ({ id }) => {
    try { return (await api(`/api/i/${id}/approvals/count`)).pending; } catch { return 0; }
  }));
  const total = counts.reduce((sum, count) => sum + count, 0);
  document.title = `${total ? `(${total}) ` : ''}Perennis 控制台`;
  const number = total === 0 ? 'P' : total > 99 ? '99+' : String(total);
  const icon = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="${total ? '#b54720' : '#2f6f5e'}"/><text x="16" y="22" text-anchor="middle" font-size="${total > 9 ? 12 : 17}" fill="white">${number}</text></svg>`;
  favicon.href = `data:image/svg+xml,${encodeURIComponent(icon)}`;
}

async function render() {
  active?.abort();
  active = new AbortController();
  const { signal } = active;
  const [id, name, ...parts] = location.hash.split('?')[0].replace(/^#\/?/, '').split('/');
  runtime.hidden = true;
  page.hidden = false;
  page.replaceChildren(empty('正在连接…'));
  try {
    const instances = await api('/api/instances', { signal });
    if (signal.aborted) return;
    known = instances;
    void updatePending();
    links.replaceChildren(h('a', { href: '#/', 'aria-current': !id ? 'page' : undefined, text: '总览' }));
    for (const instance of instances) {
      const targets = instance.kind === 'agent' ? agentPages.filter((key) => key !== 'evolution' || !instance.stage || instance.stage === 's3').map((key) => [key, pages[key][0]])
        : instance.kind === 'runtime' ? [['runtime', '对话与运行状态'], ['events', '事件'], ['usage', '用量与余额'], ['maintenance', '运维']]
          : [['approvals', '审批'], ['events', '事件'], ['usage', '用量与余额'], ['maintenance', '运维']];
      links.append(h('details', { class: 'ops-nav-group', open: instance.id === id || undefined },
        h('summary', { text: instance.name }), targets.map(([key, text]) =>
          h('a', { href: route(instance.id, key), 'aria-current': instance.id === id && key === name ? 'page' : undefined, text }))));
    }
    page.replaceChildren();
    if (!id) return overview(page, { instances, reload: render, signal });
    const instance = instances.find((item) => item.id === id);
    if (!instance) throw new Error('实例不存在或已移出列表');
    if (name === 'runtime' && instance.kind === 'runtime') {
      page.hidden = true;
      runtime.hidden = false;
      const { mountRuntime } = await import('./app.js');
      if (!signal.aborted) await mountRuntime(id);
      return;
    }
    if (!Object.hasOwn(pages, name) || name === 'approvals' && instance.kind === 'runtime' ||
        !['approvals', 'events', 'usage', 'maintenance'].includes(name) && instance.kind !== 'agent') throw new Error('页面不存在');
    const endpoint = (resource) => `/api/i/${id}/${resource}`;
    await pages[name][1](page, { instance, endpoint, signal, parts: parts.map(decodeURIComponent), reload: render });
  } catch (error) {
    if (!signal.aborted) page.replaceChildren(errorText(error));
  }
}

if (hasToken) {
  window.addEventListener('hashchange', render);
  setInterval(updatePending, 3000);
  void render();
} else {
  document.getElementById('gate').hidden = false;
}
