import { api, empty, h, route, section } from './client.js';
import { followChanges } from './follow.js';

export async function story(root, { instance, endpoint, signal }) {
  const list = h('div', {}, empty('正在读取动态…'));
  const connection = h('p', { class: 'ops-muted', role: 'status' });
  root.append(h('h1', { text: '动态' }), section('智能体近况', connection, list));
  const refresh = async () => {
    const { episodes, cursor } = await api(endpoint('story'), { signal });
    list.replaceChildren(episodes.length ? h('ol', { class: 'ops-story' }, episodes.map((episode) =>
      h('li', { class: 'ops-story-item' }, h('a', { href: route(instance.id, 'episodes', episode.runId), text: episode.headline }))))
      : empty('暂无轮次动态'));
    return cursor;
  };
  const cursor = await refresh();
  void followChanges(endpoint, cursor, signal, ({ kind, event }) => kind === 'status' ||
    Boolean(event && /^(?:run\.finished|app\.(?:episode|plan|reflection|operator|learning)\.|action\.)/.test(event.type)),
  refresh, connection);
}
