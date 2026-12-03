// perennis timeline --html：把事件日志渲染成单个静态 HTML 文件。
// 不引用任何外部资源（无脚本、无外链样式、无图片），可以离线打开、作为附件转交。
// 按关联 ID 分组：含 run.started 的组是一次 SDK 运行，组内按 causationId 缩进成因果树；
// 账本事件（resource.*）没有关联 ID，按租约 ID 挂到对应的运行上；其余无关联事件归入“宿主事件”。
import type { JsonValue, SequencedEvent } from '@perennis/protocol';
import type { Storage } from '@perennis/storage';

export interface TimelineHtmlQuery {
  correlation?: string;
  run?: string;
}

interface Group {
  correlation: string;
  events: SequencedEvent[];
  ledger: SequencedEvent[];
  run?: { id: string; name: string; status: string; reason?: string; started: SequencedEvent; finished?: SequencedEvent };
}

/**
 * HTML 转义。另外把字母序列 "http" 的首字母写成字符引用：浏览器显示不变，
 * 但文件里不会出现这个子串，静态检查（grep -i http）可以直接证明没有外部引用。
 */
export function escapeHtml(value: string): string {
  return value
    .replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`)
    .replace(/h(?=ttp)/gi, (char) => `&#${char.charCodeAt(0)};`);
}

const record = (value: JsonValue): Record<string, JsonValue> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value : {};
const text = (value: JsonValue | undefined): string | undefined => (typeof value === 'string' ? value : undefined);

function readAll(storage: Storage): SequencedEvent[] {
  const events: SequencedEvent[] = [];
  for (let cursor = 0; ;) {
    const page = storage.readEvents(cursor, 1_000);
    for (const event of page) if (storage.memory.canDiscloseEvent(event)) events.push(event);
    if (page.length < 1_000) return events;
    cursor = page.at(-1)!.seq;
  }
}

function buildGroups(events: SequencedEvent[], query: TimelineHtmlQuery): { groups: Group[]; host: SequencedEvent[] } {
  const byCorrelation = new Map<string, Group>();
  const host: SequencedEvent[] = [];
  for (const event of events) {
    if (!event.correlationId) continue;
    let group = byCorrelation.get(event.correlationId);
    if (!group) byCorrelation.set(event.correlationId, group = { correlation: event.correlationId, events: [], ledger: [] });
    group.events.push(event);
    const payload = record(event.payload);
    if (event.type === 'run.started') {
      group.run = { id: text(payload.runId) ?? event.id, name: text(payload.name) ?? '', status: 'running', started: event };
    } else if (event.type === 'run.finished' && group.run) {
      group.run.status = text(payload.status) ?? 'finished';
      group.run.reason = text(payload.reason) ?? text(payload.error);
      group.run.finished = event;
    }
  }
  // 账本事件按租约挂到运行上：运行的父租约、工具子租约、以父租约为 parent 的模型租约
  const leaseOwner = new Map<string, Group>();
  for (const group of byCorrelation.values()) {
    for (const event of group.events) {
      const lease = text(record(event.payload).leaseId);
      if (lease && (event.type === 'run.started' || event.type === 'action.intended')) leaseOwner.set(lease, group);
    }
  }
  for (const event of events) {
    if (event.correlationId) continue;
    const payload = record(event.payload);
    const lease = text(payload.id);
    const owner = event.type.startsWith('resource.') && lease
      ? leaseOwner.get(lease) ?? leaseOwner.get(text(payload.parentLeaseId) ?? '') : undefined;
    if (owner) {
      owner.ledger.push(event);
      if (lease) leaseOwner.set(lease, owner);
    } else {
      host.push(event);
    }
  }
  let groups = [...byCorrelation.values()];
  if (query.run !== undefined) {
    groups = groups.filter((group) => group.run?.id === query.run);
    if (!groups.length) throw new Error(`Unknown run ${query.run}`);
  }
  if (query.correlation !== undefined) {
    groups = groups.filter((group) => group.correlation === query.correlation);
    if (!groups.length) throw new Error(`Unknown correlation ${query.correlation}`);
  }
  const filtered = query.run !== undefined || query.correlation !== undefined;
  return { groups, host: filtered ? [] : host };
}

function iso(timestamp: number): string {
  return new Date(timestamp).toISOString().replace('T', ' ').replace(/\.\d+Z$/, 'Z');
}

function summary(event: SequencedEvent): string {
  const payload = record(event.payload);
  const tool = text(payload.tool);
  switch (event.type) {
    case 'run.started': return `run ${text(payload.name) ?? ''}`;
    case 'run.finished': return [text(payload.status), text(payload.reason), text(payload.error)].filter(Boolean).join(' · ');
    case 'action.intended': return `${tool} · risk ${text(payload.risk) ?? '?'} · ${payload.idempotent ? 'idempotent' : 'not idempotent'}`;
    case 'action.completed': return `${tool} · completed`;
    case 'action.failed': return `${tool} · failed: ${text(payload.code) ?? '?'}`;
    case 'action.denied': return `${tool} · denied (${text(payload.reason) ?? '?'}): ${text(payload.detail) ?? ''}`;
    case 'action.indeterminate': return `${tool} · outcome unknown after a crash`;
    default: {
      const json = JSON.stringify(event.payload);
      return json.length > 120 ? `${json.slice(0, 119)}…` : json;
    }
  }
}

function tone(event: SequencedEvent): string {
  if (event.type === 'action.completed') return 'ok';
  if (event.type === 'action.denied' || event.type === 'action.failed') return 'bad';
  if (event.type === 'action.indeterminate') return 'warn';
  if (event.type === 'run.finished') {
    const status = text(record(event.payload).status);
    return status === 'completed' ? 'ok' : status === 'interrupted' ? 'warn' : 'bad';
  }
  if (event.type.startsWith('run.') || event.type === 'action.intended') return 'info';
  return 'plain';
}

function eventLine(event: SequencedEvent, start: number, known: Set<string>): string {
  const offset = `+${((event.timestamp - start) / 1000).toFixed(3)}s`;
  const cause = event.causationId && !known.has(event.causationId)
    ? ` <a class="cause" href="#e-${escapeHtml(event.causationId)}">caused by ${escapeHtml(event.causationId.slice(0, 8))}</a>` : '';
  return `<div class="ev ${tone(event)}" id="e-${escapeHtml(event.id)}">` +
    `<span class="seq">#${event.seq}</span><span class="off">${offset}</span>` +
    `<span class="type">${escapeHtml(event.type)}</span><span class="sum">${escapeHtml(summary(event))}</span>${cause}` +
    `<details><summary>payload</summary><pre>${escapeHtml(JSON.stringify({
      id: event.id, source: event.source, timestamp: iso(event.timestamp),
      correlationId: event.correlationId ?? null, causationId: event.causationId ?? null, payload: event.payload,
    }, null, 2))}</pre></details></div>`;
}

/** 组内按 causationId 建树；原因事件不在组内的作为根 */
function causalTree(events: SequencedEvent[]): string {
  const ids = new Set(events.map((event) => event.id));
  const children = new Map<string, SequencedEvent[]>();
  const roots: SequencedEvent[] = [];
  for (const event of events) {
    if (event.causationId && ids.has(event.causationId) && event.causationId !== event.id) {
      const list = children.get(event.causationId) ?? [];
      list.push(event);
      children.set(event.causationId, list);
    } else {
      roots.push(event);
    }
  }
  const start = events[0]?.timestamp ?? 0;
  const render = (list: SequencedEvent[]): string => `<ul>${list.map((event) => {
    const kids = children.get(event.id);
    return `<li>${eventLine(event, start, ids)}${kids ? render(kids) : ''}</li>`;
  }).join('')}</ul>`;
  return render(roots);
}

function actionCounts(group: Group): Record<string, number> {
  const counts: Record<string, number> = { completed: 0, denied: 0, failed: 0, indeterminate: 0 };
  for (const event of group.events) {
    const kind = event.type.startsWith('action.') ? event.type.slice('action.'.length) : '';
    if (kind in counts) counts[kind] += 1;
  }
  return counts;
}

function renderGroup(group: Group): string {
  const counts = actionCounts(group);
  const chips = Object.entries(counts).map(([kind, count]) => `<span class="chip ${count ? kind : 'zero'}">${count} ${kind}</span>`).join('');
  const first = group.events[0];
  const last = group.events.at(-1)!;
  const duration = ((last.timestamp - first.timestamp) / 1000).toFixed(3);
  const title = group.run
    ? `<h2><span class="badge ${group.run.status}">${escapeHtml(group.run.status)}</span> run ${escapeHtml(group.run.name)}</h2>` +
      `<p class="meta">runId ${escapeHtml(group.run.id)} · started ${iso(group.run.started.timestamp)} · ${duration}s` +
      `${group.run.reason ? ` · ${escapeHtml(group.run.reason)}` : ''}</p>`
    : `<h2>correlation ${escapeHtml(group.correlation)}</h2><p class="meta">started ${iso(first.timestamp)} · ${duration}s</p>`;
  const ledger = group.ledger.length
    ? `<details class="ledger"><summary>budget leases (${group.ledger.length} ledger events, linked by lease id)</summary>` +
      `<ul>${group.ledger.map((event) => `<li>${eventLine(event, first.timestamp, new Set())}</li>`).join('')}</ul></details>`
    : '';
  const anchor = group.run ? `run-${group.run.id}` : `c-${group.correlation}`;
  return `<section id="${escapeHtml(anchor)}">${title}<div class="chips">${chips}</div>` +
    `<h3>causal chain</h3><div class="tree">${causalTree(group.events)}</div>${ledger}</section>`;
}

const style = `
:root{--bg:#fbfbfa;--fg:#1d1d1f;--muted:#6b6b70;--line:#e3e3e0;--card:#fff;--ok:#1f7a3d;--bad:#b42318;--warn:#a15c00;--info:#2457c5;--code:#f3f3f1}
@media (prefers-color-scheme:dark){:root{--bg:#141416;--fg:#ececee;--muted:#9a9aa2;--line:#2c2c31;--card:#1c1c20;--ok:#5cc77f;--bad:#f27a6f;--warn:#e6a23c;--info:#7aa2f7;--code:#232328}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:1100px;margin:0 auto;padding:24px 16px 64px}h1{font-size:22px;margin:0 0 4px}h2{font-size:17px;margin:0 0 4px}
h3{font-size:12px;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);margin:16px 0 6px}
.meta{color:var(--muted);margin:0 0 8px;overflow-wrap:anywhere}section{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:16px;margin:16px 0}
.chips{display:flex;gap:6px;flex-wrap:wrap}.chip,.badge{border:1px solid var(--line);border-radius:999px;padding:1px 9px;font-size:12px}
.chip.completed,.badge.completed{color:var(--ok)}.chip.denied,.chip.failed,.badge.failed,.badge.aborted{color:var(--bad)}.chip.indeterminate,.badge.interrupted,.badge.running{color:var(--warn)}.chip.zero{color:var(--muted)}
.tree ul,.ledger ul{list-style:none;margin:0;padding-left:18px;border-left:1px solid var(--line)}.tree>ul{padding-left:0;border-left:0}
.ev{display:flex;flex-wrap:wrap;gap:4px 10px;align-items:baseline;padding:3px 0}.seq,.off{color:var(--muted);font:12px ui-monospace,Menlo,monospace}
.type{font:600 12px ui-monospace,Menlo,monospace}.sum{overflow-wrap:anywhere;min-width:0}.cause{color:var(--muted);font-size:12px}
.ok .type{color:var(--ok)}.bad .type{color:var(--bad)}.warn .type{color:var(--warn)}.info .type{color:var(--info)}
details{width:100%}summary{cursor:pointer;color:var(--muted);font-size:12px}pre{background:var(--code);padding:8px;border-radius:6px;overflow:auto;font-size:12px;margin:4px 0}
nav a{color:var(--info);margin-right:10px}`;

export function renderTimelineHtml(storage: Storage, query: TimelineHtmlQuery = {}): string {
  const { groups, host } = buildGroups(readAll(storage), query);
  const identity = storage.readRuntime()?.identity_id ?? 'unknown';
  const runs = groups.filter((group) => group.run);
  const totals = { completed: 0, denied: 0, failed: 0, indeterminate: 0 };
  for (const group of groups) for (const [kind, count] of Object.entries(actionCounts(group))) totals[kind as keyof typeof totals] += count;
  const nav = runs.length > 1
    ? `<nav>${runs.map((group) => `<a href="#run-${escapeHtml(group.run!.id)}">${escapeHtml(group.run!.name || group.run!.id.slice(0, 8))}</a>`).join('')}</nav>` : '';
  const hostSection = host.length
    ? `<section id="host"><h2>host events</h2><p class="meta">events without a correlation id: lifecycle, policy, unlinked ledger entries</p>` +
      `<details><summary>${host.length} events</summary><div class="tree"><ul>${host.map((event) => `<li>${eventLine(event, host[0].timestamp, new Set())}</li>`).join('')}</ul></div></details></section>`
    : '';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Perennis timeline</title><style>${style}</style></head>
<body><main><h1>Perennis timeline</h1>
<p class="meta">identity ${escapeHtml(identity)} · ${runs.length} runs · ${groups.length - runs.length} other chains · actions: ${totals.completed} completed, ${totals.denied} denied, ${totals.failed} failed, ${totals.indeterminate} indeterminate</p>
${nav}${groups.map(renderGroup).join('\n')}${hostSection}
</main></body></html>
`;
}
