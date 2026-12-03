import { api, h, route, section, table } from './client.js';

export async function strategies(root, { instance, endpoint, signal }) {
  const rows = await api(endpoint('strategies'), { signal });
  const names = { active: '活跃', paused: '自动暂停', abandoned: '已放弃' };
  root.append(h('h1', { text: '策略' }), section('策略表现',
    table(['策略', '状态', '轮数', 'token', '进度', '每千 token 进度', 'UCB', '最近经验'], rows.map((row) => [
      h('a', { href: `${route(instance.id, 'episodes')}?strategy=${encodeURIComponent(row.id)}`, text: row.title }),
      names[row.status], row.episodes, row.spentTokens, row.progressUsd, row.progressPerKToken.toLocaleString('zh-CN'),
      row.ucb?.toFixed(4), row.lastLesson,
    ]), '尚无策略')));
}
