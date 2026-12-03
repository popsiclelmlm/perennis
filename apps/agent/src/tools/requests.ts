import { incomeClaim, recordAgentEvent } from '@perennis/agent';
import { newId } from '@perennis/protocol';
import { normalizeDecimal, parseDecimal } from '@perennis/storage';
import type { Storage } from '@perennis/storage';
import { credentialPattern } from './credentials.ts';
import type { Credentials } from './credentials.ts';
import { defineTool, parameters } from './registry.ts';
import type { ToolRegistry } from './registry.ts';
import { publicUrl } from './web.ts';

const label = { type: 'string', minLength: 1, maxLength: 120 };
const slug = { type: 'string', pattern: credentialPattern };
const details = { type: 'string', minLength: 1, maxLength: 1000 };
const amount = { type: 'string', minLength: 1, maxLength: 100 };

export type Message = { platform: string; recipient: string; text: string };
export type MessageSender = (message: Message, signal: AbortSignal) => Promise<{ sent: boolean }>;

export function messageSender(endpoints: Record<string, { endpoint: string; credentialRef?: string }>,
  transport: typeof fetch, credentials: Credentials): MessageSender {
  return async (message, signal) => {
    const config = Object.hasOwn(endpoints, message.platform) ? endpoints[message.platform] : undefined;
    if (!config) throw new Error('Message platform is not configured');
    const address = publicUrl(config.endpoint);
    if (address.protocol !== 'https:') throw new Error('Message endpoint must use HTTPS');
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (config.credentialRef) headers.Authorization = `Bearer ${credentials.resolve(config.credentialRef)}`;
    const reply = await transport(address, { method: 'POST', redirect: 'error', signal, headers,
      body: JSON.stringify({ recipient: message.recipient, text: message.text }) });
    await reply.body?.cancel();
    return { sent: reply.ok };
  };
}

export function registerRequests(registry: ToolRegistry, storage: Storage, send: MessageSender) {
  registry.add(defineTool('account.register', {
    description: 'Ask the operator to create a dedicated platform account.',
    parameters: parameters({ platform: slug, purpose: details, username: slug }),
    risk: 'high', idempotent: false,
    async execute(args: { platform: string; purpose: string; username: string }, { runId }) {
      const requestId = newId();
      recordAgentEvent(storage, 'app.account.requested', { requestId, ...args }, runId);
      return { value: { requestId } };
    },
  }));
  registry.add(defineTool('ledger.claim_income', {
    description: 'Declare income for operator confirmation.',
    parameters: parameters({ amount, note: details }), risk: 'low', idempotent: false,
    async execute(args: { amount: string; note: string }, { runId }) {
      const claim = incomeClaim(args.amount, args.note);
      recordAgentEvent(storage, 'app.income.claimed', claim, runId);
      return { value: { claimId: claim.claimId } };
    },
  }));
  registry.add(defineTool('ledger.request_spend', {
    description: 'Request a manual USD payment from the operator.',
    parameters: parameters({ amount, purpose: details, payee: label }), risk: 'high', idempotent: false,
    validateArguments(args: { amount: string }) {
      try { if (parseDecimal(args.amount).units > 0n) return; } catch { /* 统一返回参数错误。 */ }
      return 'Expected a positive USD amount';
    },
    async execute(args: { amount: string; purpose: string; payee: string }, { runId }) {
      const requestId = newId();
      recordAgentEvent(storage, 'app.spend.requested', { requestId, ...args, amount: normalizeDecimal(args.amount) }, runId);
      return { value: { requestId } };
    },
  }));
  registry.add(defineTool('message.send', {
    description: 'Send a message through a configured platform using a recipient alias.',
    parameters: parameters({ platform: slug, recipient: slug, text: { type: 'string', minLength: 1, maxLength: 10_000 } }),
    risk: 'high', idempotent: false,
    async execute(args: Message, { signal }) {
      const result = await send(args, signal);
      if (!result.sent) throw new Error('Message provider refused delivery');
      return { value: { sent: true } };
    },
  }));
}

export function fulfillAccount(storage: Storage, requestId: string, credentialRef: string, credentials: Credentials): string {
  credentials.resolve(credentialRef);
  return storage.transaction(() => {
    const find = storage.db.prepare("SELECT id FROM events WHERE type=? AND json_extract(payload,'$.requestId')=?");
    const requested = find.get('app.account.requested', requestId);
    if (!requested || find.get('app.account.fulfilled', requestId)) throw new Error('Account request is not pending');
    return recordAgentEvent(storage, 'app.account.fulfilled', { requestId, credentialRef });
  });
}

export function accountRequests(storage: Storage) {
  const rows = storage.db.prepare(`
    SELECT timestamp, payload, correlation_id AS correlationId FROM events r WHERE type = 'app.account.requested'
      AND NOT EXISTS (SELECT 1 FROM events f WHERE f.type = 'app.account.fulfilled'
        AND json_extract(f.payload, '$.requestId') = json_extract(r.payload, '$.requestId'))
    ORDER BY r.seq DESC LIMIT 200
  `).all();
  return rows.map(({ timestamp, payload, correlationId }) => ({
    ...JSON.parse(String(payload)) as { requestId: string; platform: string; purpose: string; username: string }, timestamp, correlationId,
  }));
}
