import { api, bindForm, empty, h, label, localTime, post, route, section } from './client.js';
import { followChanges } from './follow.js';

const replyKey = (instance) => `perennis-agent-replies:${instance.id}:${instance.database}`;

export function replyCursor(instance) {
  try {
    const cursor = Number(localStorage.getItem(replyKey(instance)));
    return Number.isSafeInteger(cursor) && cursor >= 0 ? cursor : 0;
  } catch { return 0; }
}

function rememberReplies(instance, cursor) {
  if (cursor > replyCursor(instance)) {
    try { localStorage.setItem(replyKey(instance), String(cursor)); }
    catch { /* 浏览器禁用本地存储时仍可查看对话。 */ }
  }
}

export async function agentDialogue(root, { instance, endpoint, signal }) {
  const messages = h('div', {}, empty('正在读取对话…'));
  const connection = h('p', { class: 'ops-muted', role: 'status' });
  const result = h('div', { role: 'status' });
  const text = h('textarea', { name: 'text', rows: 4, required: true, class: 'ops-dialogue-input', placeholder: '给智能体留言' });
  const form = h('form', {}, label('消息', text),
    h('div', { class: 'ops-actions' }, h('button', { type: 'submit', text: '发送消息' })));
  root.append(h('h1', { text: '对话' }), section('发送操作员消息', form, result), section('消息与回复', connection, messages));

  const episodeLink = (runId, index) => h('a', { href: route(instance.id, 'episodes', runId), text: index ? `第 ${index} 轮` : '所属轮次' });
  const refresh = async () => {
    const { entries, cursor } = await api(endpoint('messages'), { signal });
    const list = h('ol', { class: 'ops-story' });
    const seen = entries.filter(({ kind }) => kind === 'reply').at(-1)?.seq ?? 0;
    for (const entry of entries) {
      if (entry.kind === 'message') {
        const { message, readIn, replied } = entry;
        list.append(h('li', { class: 'ops-dialogue-item', id: `msg-${message.messageId}` },
          h('p', { class: 'ops-muted' }, `操作员 · ${localTime(message.createdAt)} · `,
            readIn ? ['在', episodeLink(readIn.runId, readIn.index), '读到'] : '未读', replied ? ' · 已回复' : null),
          h('p', { class: 'ops-dialogue-text', text: message.text })));
      } else {
        const { reply, index } = entry;
        list.append(h('li', { class: 'ops-dialogue-item' },
          h('p', { class: 'ops-muted' }, `智能体 · ${localTime(entry.at)} · `, episodeLink(reply.runId, index)),
          h('p', { class: 'ops-dialogue-text', text: reply.text })));
      }
    }
    messages.replaceChildren(entries.length ? list : empty('暂无对话'));
    rememberReplies(instance, seen);
    return cursor;
  };
  bindForm(form, result, async ({ text: input }) => {
    if (!input.trim() || [...input].length > 4000) throw new Error('消息须包含 1 到 4000 个字符');
    const sent = await post(endpoint('messages'), { text: input });
    text.value = '';
    result.replaceChildren(h('p', { text: `${sent.waking ? '已唤醒' : '已排队'}，第 ${sent.nextEpisode} 轮将读到这条消息` }));
  });
  const cursor = await refresh();
  void followChanges(endpoint, cursor, signal, ({ event }) => Boolean(event?.type.startsWith('app.operator.')), refresh, connection);
}
