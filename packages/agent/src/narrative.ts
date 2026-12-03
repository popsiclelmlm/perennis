import type { JsonValue } from '@perennis/protocol';
import type { Storage } from '@perennis/storage';
import type { EpisodePlan, Reflection } from './loop.ts';

export interface EpisodeNarrative {
  runId: string;
  index: number;
  startedAt: number;
  endedAt?: number;
  status: 'running' | 'reflected' | 'invalid_plan' | 'invalid_reflection' | 'aborted' | 'failed' | 'interrupted';
  phase?: 'planning' | 'executing' | 'reflecting';
  headline: string;
  intent?: string;
  actions: { tool: string; ok: number; failed: Record<string, number>; denied: Record<string, number> }[];
  outputs: string[];
  conclusion?: string;
  strategyUpdate?: Reflection['strategyUpdate'];
  gaps: string[];
  problem?: string;
  messages: { read: number; replied: number };
}

type EpisodeStart = { runId: string; correlationId: string; startedAt: number; index: number; seq: number };
type EpisodeRecord = { id: string; type: string; timestamp: number; payload: Record<string, JsonValue> };
type Action = EpisodeNarrative['actions'][number];

const errors: Record<string, string> = {
  http_401: '网站要求身份验证（401）', http_403: '网站拒绝访问（403）', http_404: '网页不存在（404）',
  http_429: '网站请求超出频率限制（429）', network_error: '网络不通', search_unavailable: '搜索服务不可用',
  gateway_timeout: '模型请求超时（gateway_timeout）', gateway_stream: '模型网关响应流中断（gateway_stream）',
  timeout: '超时', invalid_arguments: '参数不合法', invalid_json: '参数 JSON 不合法', invalid_url: '网址不合法',
  invalid_path: '文件路径不合法', not_found: '文件不存在', too_large: '内容超出大小限制', too_many_redirects: '重定向次数过多',
  'The reply contains no JSON object': '回复没有 JSON 对象', policy: '策略拒绝', schema: '参数不符合要求',
  approval: '未获得批准', rate_limit: '超出调用频率限制', budget: '预算不足', model_budget_exceeded: '模型预算不足',
  unregistered: '工具未注册', not_running: '实例未运行', definition_changed: '工具定义已变更',
  stopped: '实例已停止', paused: '实例已暂停', closed: '进程已退出', line_out_of_range: '起始行超出文件行数',
};
// 多处替换的错误码带段号，如 edit_not_found.2
const editErrors: Record<string, string> = {
  edit_not_found: '要替换的原文没找到', edit_ambiguous: '要替换的原文出现了不止一次', edit_overlap: '几处替换的范围重叠',
};
const actions: Record<string, [string, string]> = {
  'web.search': ['搜索', '次'], 'web.fetch': ['抓取网页', '次'], 'http.get': ['读取网页', '次'],
  'notes.write': ['写笔记', '篇'], 'notes.read': ['读笔记', '次'], 'learning.update': ['更新学习议程', '条'],
  'ledger.read': ['查看账本', '次'], 'operator.reply': ['回复操作员', '次'],
};
const strategyNames = { continue: '继续', adjust: '调整', abandon: '放弃' };
export const phaseNames = { planning: '规划', executing: '执行', reflecting: '反思' };

export function describeEpisodeError(code: string): string {
  const gateway = /^Transient model gateway failure \(([a-z0-9_.-]+)\)$/.exec(code);
  if (gateway) code = gateway[1];
  if (Object.hasOwn(errors, code)) return errors[code];
  const gatewayHttp = /^gateway_http_(\d{3})$/.exec(code);
  if (gatewayHttp) return `模型网关返回错误（${gatewayHttp[1]}）`;
  if (code === 'gateway_transport') return '无法连接模型网关（gateway_transport）';
  // 网关直接透传的 HTTP 错误，如 402: {"message":"Grok: ... usage balance exhausted"}
  const passthrough = /^(\d{3}): /.exec(code);
  if (passthrough) {
    if (passthrough[1] === '402' || /balance exhausted|quota|insufficient/i.test(code)) return `模型额度用尽（${passthrough[1]}），需等额度重置或更换模型`;
    return `模型网关返回错误（${passthrough[1]}）`;
  }
  const edit = /^(edit_[a-z_]+)\.(\d+)$/.exec(code);
  if (edit && Object.hasOwn(editErrors, edit[1])) return `第 ${edit[2]} 处${editErrors[edit[1]]}`;
  if (code.startsWith('invalid_arguments.')) return `参数 ${code.slice('invalid_arguments.'.length)} 不合法`;
  const http = /^(?:search_)?http_(\d{3})$/.exec(code);
  return http ? `网站返回错误（${http[1]}）` : code;
}

const clockFormat = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
export const narrativeTime = (time: number) => clockFormat.format(time);
const singleLine = (text: string) => text.replace(/[\r\n\u2028\u2029]+/g, ' ');
function clip(text: string, length: number) {
  const chars = [...text];
  return chars.length <= length ? text : chars.slice(0, length).join('');
}

function duration(start: number, end: number) {
  const seconds = Math.floor(Math.max(0, end - start) / 1000);
  return seconds >= 60 ? `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒` : `${seconds} 秒`;
}

function references(storage: Storage, last: number, runId?: string): EpisodeStart[] {
  return storage.db.prepare(`
    SELECT s.seq, s.timestamp AS startedAt, r.correlation_id AS correlationId, json_extract(r.payload,'$.runId') AS runId,
      (SELECT COUNT(*) FROM events n WHERE n.type='app.episode.started' AND n.seq <= s.seq) AS "index"
    FROM events s JOIN events r ON r.id=s.causation_id
    WHERE s.type='app.episode.started' AND r.type='run.started'
      AND json_extract(r.payload,'$.name')='episode' AND (? IS NULL OR json_extract(r.payload,'$.runId')=?)
    ORDER BY s.seq DESC LIMIT ?
  `).all(runId ?? null, runId ?? null, last) as unknown as EpisodeStart[];
}

function project(storage: Storage, start: EpisodeStart): { narrative: EpisodeNarrative; lastTool: string | null } | null {
  const rows = storage.db.prepare(`
    SELECT id FROM events WHERE correlation_id = ? AND seq >= ?
    AND (type LIKE 'app.episode.%' OR type LIKE 'app.operator.%' OR type LIKE 'action.%' OR type IN (
      'run.finished','app.plan.invalid','app.reflection.invalid','app.learning.updated','app.learning.acquired'))
    ORDER BY seq
  `).all(start.correlationId, start.seq).flatMap((row) => {
    const event = storage.readEvent(String(row.id));
    if (!event || !storage.memory.canDiscloseEvent(event)) return [];
    return [{ id: event.id, type: event.type, timestamp: event.timestamp, payload: event.payload as EpisodeRecord['payload'] }];
  });
  if (rows[0]?.type !== 'app.episode.started') return null;
  const find = (type: string) => rows.findLast((row) => row.type === type);
  const finish = find('run.finished');
  const plan = find('app.episode.planned')?.payload.plan as EpisodePlan | undefined;
  const reflection = find('app.episode.reflected')?.payload.reflection as Reflection | undefined;
  const invalid = find('app.plan.invalid') ?? find('app.reflection.invalid');
  const runStatus = finish?.payload.status;
  const status = !finish ? 'running' : runStatus === 'aborted' || runStatus === 'failed' || runStatus === 'interrupted' ? runStatus
    : reflection ? 'reflected' : invalid?.type === 'app.plan.invalid' ? 'invalid_plan'
      : invalid ? 'invalid_reflection' : 'failed';
  const phase = find('app.episode.reflecting') ? 'reflecting' : plan ? 'executing' : 'planning';
  const narrative: EpisodeNarrative = { runId: start.runId, index: start.index, startedAt: start.startedAt,
    ...(finish ? { endedAt: finish.timestamp } : {}), status, ...(status === 'running' ? { phase } : {}),
    headline: '', actions: [], outputs: [], gaps: [], messages: { read: 0, replied: 0 } };
  if (plan) narrative.intent = clip(plan.prediction.outcome, 200);
  if (reflection) {
    narrative.conclusion = clip(reflection.lesson, 300);
    narrative.strategyUpdate = reflection.strategyUpdate;
    narrative.gaps = reflection.capabilityGaps.map(({ need }) => clip(need, 120));
  }

  const calls = new Map<string, Map<string, string>>();
  const totals = new Map<string, Action>();
  const readMessages = new Set<JsonValue>();
  const outputs = new Set<string>();
  let lastTool: string | null = null;
  for (const { type, payload } of rows) {
    if (type === 'app.operator.read' && Array.isArray(payload.messageIds)) for (const id of payload.messageIds) readMessages.add(id);
    if (type === 'app.operator.reply') narrative.messages.replied++;
    if ((type === 'app.learning.updated' || type === 'app.learning.acquired') && typeof payload.need === 'string') {
      outputs.add(`学习议程：${clip(payload.need, 120)}`);
    }
    if (typeof payload.tool !== 'string' || typeof payload.callId !== 'string' ||
        !['action.intended', 'action.approval_requested', 'action.completed', 'action.failed', 'action.denied', 'action.indeterminate'].includes(type)) continue;
    lastTool = payload.tool;
    const toolCalls = calls.get(lastTool) ?? new Map<string, string>();
    toolCalls.set(payload.callId, type);
    calls.set(lastTool, toolCalls);
    const total = totals.get(lastTool) ?? { tool: lastTool, ok: 0, failed: Object.create(null), denied: Object.create(null) };
    totals.set(lastTool, total);
    if (type === 'action.completed') {
      total.ok++;
      const result = payload.result as { path?: string } | undefined;
      if (lastTool === 'notes.write' && typeof result?.path === 'string') outputs.add(result.path);
    } else if (type === 'action.failed' || type === 'action.denied') {
      const bucket = type === 'action.failed' ? total.failed : total.denied;
      const reason = String(payload.code ?? payload.reason ?? '未知原因');
      bucket[reason] = (bucket[reason] ?? 0) + 1;
    }
  }
  narrative.actions = [...totals.values()];
  narrative.outputs = [...outputs];
  narrative.messages.read = readMessages.size;
  const label = `第 ${start.index} 轮`;
  if (status === 'running') {
    const current = [...calls].map(([tool, entries]) => `${tool} ${entries.size} 次`).join('、');
    narrative.headline = `${label}进行中：正在${phaseNames[phase]}${current ? `，已调用 ${current}` : ''}`;
    return { narrative, lastTool };
  }

  const time = narrativeTime(start.startedAt);
  const actionText = [...totals.values()].flatMap(({ tool, ok, failed, denied }) => {
    const [verb, unit] = Object.hasOwn(actions, tool) ? actions[tool] : [tool, '次'];
    const problems = (counts: Record<string, number>) => Object.entries(counts)
      .map(([code, count]) => `${describeEpisodeError(code)} ×${count}`).join('、');
    return [ok ? `${verb} ${ok} ${unit}` : '', Object.keys(failed).length ? `${verb}失败（${problems(failed)}）` : '',
      Object.keys(denied).length ? `${verb}被拒（${problems(denied)}）` : ''].filter(Boolean);
  }).join('，');
  const work = actionText || (calls.size ? '本轮操作未完成' : '本轮没有执行任何操作');
  if (status === 'reflected' && reflection) {
    const thought = narrative.intent ? `想做：${narrative.intent} → ` : '';
    const elapsed = finish ? `，耗时 ${duration(start.startedAt, finish.timestamp)}` : '';
    narrative.headline = singleLine(`${label}（${time}${elapsed}）：${thought}${work} → 结论：${narrative.conclusion}（策略：${strategyNames[reflection.strategyUpdate]}）`);
  } else {
    const reason = describeEpisodeError(clip(String(invalid?.payload.error ?? finish?.payload.reason ?? finish?.payload.error ?? '无详细原因'), 300));
    narrative.problem = status === 'interrupted' ? '运行中断，进程恢复时结束了这轮'
      : status === 'invalid_plan' ? `计划格式无效：${reason}`
        : status === 'invalid_reflection' ? `反思格式无效：${reason}`
          : `${phaseNames[phase]}阶段${status === 'aborted' ? '中止：' : '失败：'}${reason}`;
    narrative.headline = singleLine(`${label}（${time}）：${narrative.problem}，${work}`);
  }
  return { narrative, lastTool };
}

export function episodeIndex(storage: Storage, runId: string): number | null {
  return references(storage, 1, runId)[0]?.index ?? null;
}

export function episodeNarrative(storage: Storage, runId: string): EpisodeNarrative | null {
  const [start] = references(storage, 1, runId);
  return start ? project(storage, start)?.narrative ?? null : null;
}

export function episodeStory(storage: Storage, last = 10): EpisodeNarrative[] {
  if (!Number.isSafeInteger(last) || last < 1 || last > 1000) throw new Error('轮次数须为 1 到 1000 的整数');
  return references(storage, last).flatMap((start) => {
    const row = project(storage, start);
    return row ? [row.narrative] : [];
  });
}

export function latestEpisodeState(storage: Storage) {
  const latest = references(storage, 4).flatMap((start) => {
    const row = project(storage, start);
    return row ? [row] : [];
  });
  const current = latest.find(({ narrative }) => narrative.status === 'running');
  const finished = latest.filter(({ narrative }) => narrative.status !== 'running').slice(0, 3);
  const failures = new Map<string, number>();
  for (const { narrative } of finished) for (const action of narrative.actions) {
    for (const [code, count] of Object.entries(action.failed)) failures.set(code, (failures.get(code) ?? 0) + count);
  }
  const errors = [...failures].sort(([a, countA], [b, countB]) => countB - countA || a.localeCompare(b))
    .map(([code, count]) => ({ code, label: describeEpisodeError(code), count }));
  const count = errors.reduce((sum, item) => sum + item.count, 0);
  return { current, recent: finished[0]?.narrative ?? null, alerts: { episodes: finished.length, count, errors,
    headline: count ? `最近 ${finished.length} 轮：工具失败 ${count} 次（${errors.map(({ label, count: n }) => `${label} ×${n}`).join('，')}）` : null } };
}
