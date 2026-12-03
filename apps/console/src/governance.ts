import { existsSync, readFileSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { confirmIncome } from '@perennis/agent';
import { budgetUsedToday, applyBalanceConfig, collectBalances, httpJsonSource, loadBalanceConfig } from '@perennis/runtime';
import { approvalQueue, canonicalJson, decideApproval, explainTool, pendingApprovals, recentToolOutcomes } from '@perennis/sdk';
import { balanceAccounts, balanceHistory, BalanceBook, compareDecimal, parseDecimal, readPrices, usageBuckets, usageReport } from '@perennis/storage';
import type { Storage } from '@perennis/storage';
import { policyV2Schema } from '@perennis/protocol';
import type { JsonValue, PolicyV2 } from '@perennis/protocol';
import { checkPolicyText, policyJsonSchema } from '../../cli/src/policy.ts';
import { root } from '../../agent/src/config.ts';
import { effectivePolicy } from '../../agent/src/inspection.ts';
import { Credentials } from '../../agent/src/tools/credentials.ts';
import { accountRequests, fulfillAccount } from '../../agent/src/tools/requests.ts';
import { inspectPolicy } from './agent-read.ts';
import { replaceWithBackup, writableFile } from './files.ts';
import { HttpError, requireConfirmation } from './http.ts';
import { instancePath } from './registry.ts';
import type { Instance } from './registry.ts';

const dayMs = 86_400_000;
const policyIdentity = ({ budget: _budget, tools, ...unchanged }: PolicyV2) => ({
  ...unchanged, tools: Object.fromEntries(Object.entries(tools).map(([name, { maxPerHour: _max, reserve: _reserve, ...rule }]) => [name, rule])),
});

function policyResource(base: string, instance: Instance, storage: Storage) {
  const { path, stage, inventory } = inspectPolicy(base, instance, storage);
  const file = relative(base, path).startsWith('..') ? basename(path) : relative(base, path);
  const text = readFileSync(path, 'utf8');
  const checked = checkPolicyText(text, file);
  const editable = checked.ok && stage !== 's3' && instance.stage !== 's3' && writableFile(path, base);
  return { path, stage, inventory, file, text, checked, editable };
}

export function budgetSummary(base: string, instance: Instance, storage: Storage, now: number) {
  if (instance.kind === 'runtime') return { daily: storage.readRuntime()?.daily_budget ?? 0, usedToday: budgetUsedToday(storage, now) };
  if (instance.kind !== 'agent') return null;
  const { path, stage } = inspectPolicy(base, instance, storage);
  const policy = effectivePolicy(policyV2Schema.parse(JSON.parse(readFileSync(path, 'utf8'))), stage);
  const period = new Date(now).toISOString().slice(0, 10);
  const rows = storage.db.prepare(`
    SELECT consumed FROM resource_leases WHERE period = ? AND parent_id IS NULL AND consumed IS NOT NULL
  `).all(period);
  const totals = new Map<string, bigint>();
  for (const row of rows) {
    for (const [unit, amount] of Object.entries(JSON.parse(String(row.consumed)) as Record<string, string | number>)) {
      totals.set(unit, (totals.get(unit) ?? 0n) + BigInt(amount));
    }
  }
  return { limits: policy.budget.daily, spent: Object.fromEntries([...totals].map(([unit, amount]) => [unit, String(amount)])) };
}

export function governanceRead(base: string, instance: Instance, storage: Storage, resource: string, params: URLSearchParams, now: number) {
  if (resource === 'approvals/count' && instance.kind !== 'runtime') return { pending: pendingApprovals(storage, now).length };
  if (resource === 'approvals' && instance.kind !== 'runtime') {
    const credentials = new Credentials(join(base, 'secrets'));
    return { ...approvalQueue(storage, now), accounts: instance.kind === 'agent' ? accountRequests(storage) : [],
      credentialReferences: instance.kind === 'agent' ? credentials.references() : [] };
  }
  if (instance.kind === 'agent' && resource === 'policy/schema') return policyJsonSchema();
  if (instance.kind === 'agent' && resource === 'policy') {
    const { stage, file, checked, text, editable } = policyResource(base, instance, storage);
    return { stage, ...checked, file, text: checked.ok ? text : null, editable };
  }
  if (instance.kind === 'agent' && resource === 'tools') {
    const { text, stage, inventory, checked } = policyResource(base, instance, storage);
    if (!checked.ok) throw new HttpError(409, '请先修复策略文件');
    const policy = effectivePolicy(policyV2Schema.parse(JSON.parse(text)), stage);
    const statistics = recentToolOutcomes(storage, now - dayMs);
    return { inventoryRecorded: inventory !== null, tools: (inventory?.tools ?? []).map((tool) => ({
      ...tool, explanation: explainTool(policy, tool.name, { declaredRisk: tool.risk, riskFromPolicy: tool.riskFromPolicy,
        definitionSha256: tool.definitionSha256, reserve: tool.reserve }),
      statistics: statistics.filter((row) => row.tool === tool.name),
    })), statistics };
  }
  if (resource === 'usage') {
    const end = Date.parse(new Date(now).toISOString().slice(0, 10)) + dayMs;
    const start = end - 30 * dayMs;
    return { ...usageReport(storage, start, end, readPrices(join(root, 'config/models.json'), false)),
      daily: usageBuckets(storage, start, end, 'day'), hourly: usageBuckets(storage, end - dayMs, end, 'hour'),
      budget: budgetSummary(base, instance, storage, now) };
  }
  if (resource === 'balances') {
    const book = new BalanceBook(storage);
    const account = params.get('account');
    if (account) return balanceHistory(book, account, params.get('kind') ?? undefined).slice(0, 300);
    return { accounts: balanceAccounts(book).map((row) => ({
      ...row, balances: row.balances.map((balance) => ({ ...balance, low: balance.amount !== null && balance.below !== null &&
        compareDecimal(parseDecimal(balance.amount), parseDecimal(balance.below)) < 0 })),
    })), configured: existsSync(instancePath(base, instance.balancesConfig ?? 'config/balances.json')) };
  }
}

type Audit = (name: string, parameters?: JsonValue) => void;

export async function governanceWrite(base: string, instance: Instance, storage: Storage, resource: string, body: Record<string, unknown>,
  now: number, audit: Audit, transport?: typeof fetch) {
  if (instance.kind !== 'runtime' && resource.startsWith('approvals/')) {
    const callId = resource.slice(10);
    const { action, note, reason } = body;
    if (action !== 'approve' && action !== 'reject') throw new HttpError(400, '未知的审批决定');
    const text = action === 'reject' ? reason : note;
    if (action === 'reject') {
      requireConfirmation(body);
      if (typeof text !== 'string' || !text.trim()) throw new HttpError(400, '拒绝审批必须填写原因');
    }
    if (text !== undefined && (typeof text !== 'string' || !text.trim() || text.length > 2000)) throw new HttpError(400, '审批说明无效');
    audit(`approval.${action}`, { callId });
    return { eventId: decideApproval(storage, callId, action === 'approve' ? 'approved' : 'rejected', text as string | undefined, now) };
  }
  const income = /^income\/([^/]+)\/confirm$/.exec(resource);
  if (instance.kind === 'agent' && income) {
    requireConfirmation(body);
    audit('income.confirm', { claimId: income[1] });
    return { snapshotId: confirmIncome(storage, income[1], now) };
  }
  const account = /^accounts\/([^/]+)\/fulfill$/.exec(resource);
  if (instance.kind === 'agent' && account) {
    requireConfirmation(body);
    if (typeof body.credentialRef !== 'string') throw new HttpError(400, '请选择凭据引用名');
    audit('account.fulfill', { requestId: account[1] });
    return { eventId: fulfillAccount(storage, account[1], body.credentialRef, new Credentials(join(base, 'secrets'))) };
  }
  if (instance.kind === 'agent' && (resource === 'policy/check' || resource === 'policy')) {
    const policy = policyResource(base, instance, storage);
    if (resource === 'policy/check') {
      return typeof body.text === 'string' ? checkPolicyText(body.text, policy.file) : policy.checked;
    }
    requireConfirmation(body);
    if (!policy.editable) throw new HttpError(403, '该策略受保护，只能读取');
    if (typeof body.text !== 'string' || body.sha256 !== policy.checked.sha256) throw new HttpError(409, '策略已更改，请重新读取');
    const checked = checkPolicyText(body.text, policy.file);
    if (!checked.ok) throw new HttpError(400, '策略校验失败，请先使用「检查」查看详情');
    const original = policyV2Schema.parse(JSON.parse(policy.text));
    const next = policyV2Schema.parse(JSON.parse(body.text));
    if (canonicalJson(policyIdentity(original)) !== canonicalJson(policyIdentity(next))) {
      throw new HttpError(403, '只允许修改 budget、maxPerHour 和 reserve');
    }
    audit('policy.save', { before: policy.checked.sha256, after: checked.sha256 });
    const backup = replaceWithBackup(policy.path, body.text, policy.text, base);
    return { ...checked, backup: relative(base, backup), restartRequired: true };
  }
  if (resource === 'balances/fetch') {
    const path = instancePath(base, instance.balancesConfig ?? 'config/balances.json');
    if (!existsSync(path)) throw new HttpError(409, '还未配置余额来源');
    const config = loadBalanceConfig(path);
    audit('balances.fetch', { sources: config.sources.length });
    applyBalanceConfig(new BalanceBook(storage, () => now), config);
    return collectBalances(storage, config.sources.map((source) => httpJsonSource(source, { transport, now: () => now })), { now: () => now });
  }
}
