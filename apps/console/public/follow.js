import { fetchApi } from './client.js';

// 使用实例流的游标补齐断线期间的变化，保持令牌只在请求头。
export async function followChanges(endpoint, cursor, signal, relevant, refresh, connection) {
  while (!signal.aborted) {
    try {
      const response = await fetchApi(`${endpoint('stream')}?after=${cursor}`, { signal });
      connection.textContent = '实时更新已连接';
      let buffer = '';
      for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
        buffer += chunk;
        const frames = buffer.split('\n\n');
        buffer = frames.pop();
        let changed = false;
        for (const frame of frames) {
          const line = frame.split('\n').find((value) => value.startsWith('data: '));
          if (!line) continue;
          const message = JSON.parse(line.slice(6));
          cursor = Math.max(cursor, message.event?.seq ?? message.cursor ?? cursor);
          if (relevant(message)) changed = true;
        }
        if (changed) await refresh();
      }
    } catch {
      // 断线后保留当前页面数据，重新连接前先同步快照。
    }
    if (!signal.aborted) {
      connection.textContent = '实时更新已断开，正在重连…';
      await new Promise((resolve) => setTimeout(resolve, 1000));
      if (!signal.aborted) {
        try { cursor = await refresh(); } catch { /* 等待下次连接。 */ }
      }
    }
  }
}
