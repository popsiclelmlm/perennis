import assert from 'node:assert/strict';
import { test } from 'node:test';
import { labModelBudget } from '../apps/lab/src/index.ts';
import { runCognition } from '../apps/runtime/src/cognition.ts';
import { ModelBudget, reconcileModelUsage, usageOverReservedType } from '../apps/runtime/src/model-budget.ts';
import type { ModelBudgetLimits } from '../apps/runtime/src/model-budget.ts';
import { LifeKernel, VirtualClock } from '../packages/kernel/src/index.ts';
import { ModelBudgetError, newId } from '../packages/protocol/src/index.ts';
import type { CognitionProvider, VerifiedModelProfile } from '../packages/protocol/src/index.ts';
import { BudgetExhaustedError } from '../packages/security/src/index.ts';
import { Storage } from '../packages/storage/src/index.ts';

const profile: VerifiedModelProfile = {
  id: 'overrun-byte-v1', modelId: 'overrun-model', contextWindow: 100_000, maxOutputTokens: 1_000,
  countInput: (body) => Buffer.byteLength(body), countText: (text) => Buffer.byteLength(text),
};
const limits: ModelBudgetLimits = {
  maxInputTokens: 10_000, maxOutputTokens: 100, totalInputTokens: 40_000, totalOutputTokens: 400, maxCalls: 4,
};

function setup() {
  const storage = new Storage(':memory:');
  const clock = new VirtualClock(Date.parse('2026-12-01T00:00:00Z'));
  const kernel = new LifeKernel(storage, clock);
  kernel.initialize('perennis-overrun', 50);
  return { storage, clock, kernel, session: kernel.claim() };
}

/** 像 Grok 那样上报超过 max_tokens 的输出（推理 token 不受 max_tokens 约束） */
function overrunProvider(extraOutput: number, requests = 1): CognitionProvider {
  return {
    modelId: profile.modelId, modelProfile: profile, supportsPreparedRequests: true,
    async reason(request) {
      const usage = [];
      for (let index = 0; index < requests; index += 1) {
        const maxOutputTokens = Math.min(request.modelBudget!.remainingOutputTokens(), profile.maxOutputTokens);
        const prepared = { dispatchId: newId(), modelProfileId: profile.id, inputTokens: 500, maxOutputTokens };
        request.beforeModelRequest(prepared);
        usage.push({ dispatchId: prepared.dispatchId, inputTokens: 300, cacheReadTokens: 50, outputTokens: maxOutputTokens + extraOutput });
      }
      request.reportUsage?.(usage);
      return { text: 'done', totalTokens: 0 };
    },
  };
}

test('an over-reserved receipt settles at actual usage, records the event and keeps the cognition running', async (t) => {
  const { storage, clock, session } = setup();
  t.after(() => storage.close());
  for (let run = 0; run < 2; run += 1) {
    const report = await runCognition(storage, session, () => clock.now(), new AbortController().signal, {
      provider: overrunProvider(150), prompt: 'Summarize.', tokenBudget: limits,
    });
    assert.equal(report.text, 'done');
  }
  const events = storage.readEvents(0, 1_000);
  assert.equal(events.filter((event) => event.type === 'cognition.completed').length, 2);
  const over = events.filter((event) => event.type === usageOverReservedType);
  assert.equal(over.length, 2);
  const payload = over[0].payload as { dispatchId: string; reserved: { outputTokens: number }; actual: { outputTokens: number } };
  assert.deepEqual([payload.reserved.outputTokens, payload.actual.outputTokens], [100, 250]);
  assert.equal(typeof payload.dispatchId, 'string');
  // 派发已结算，报告不会把它当成待对账；账本记的是实际用量
  assert.deepEqual(storage.unresolvedModelDispatches(), { pending: 0, reconcile: 0 });
  const consumed = storage.db.prepare(`SELECT consumed FROM resource_leases WHERE capability='cognition.pi'`).all()
    .map((row) => JSON.parse(String(row.consumed)) as { outputTokens: number });
  assert.deepEqual(consumed.map((row) => row.outputTokens), [250, 250]);
  assert.equal(storage.db.prepare('SELECT SUM(output_tokens) AS total FROM usage_ledger').get()?.total, 500);
  // 同一收据重放是幂等的
  assert.equal(reconcileModelUsage(storage, () => clock.now(),
    { dispatchId: payload.dispatchId, inputTokens: 300, cacheReadTokens: 50, outputTokens: 250 }), 'over_reserved');
  assert.throws(() => reconcileModelUsage(storage, () => clock.now(),
    { dispatchId: payload.dispatchId, inputTokens: 300, cacheReadTokens: 50, outputTokens: 251 }), /Conflicting/);
});

test('over-reserved usage still counts toward the per-cognition total', async (t) => {
  const { storage, clock, session } = setup();
  t.after(() => storage.close());
  // 每次预留 100，实际 300；两次后累计 600 > 总额 400：超支，按原有规则让本次认知失败
  await assert.rejects(runCognition(storage, session, () => clock.now(), new AbortController().signal, {
    provider: overrunProvider(200, 2), prompt: 'Summarize.', tokenBudget: limits,
  }), (error: unknown) => error instanceof ModelBudgetError && error.code === 'model_budget_exceeded');
  assert.equal(storage.readEvents(0, 1_000).filter((event) => event.type === usageOverReservedType).length, 2);
  assert.equal(storage.readEvents(0, 1_000).filter((event) => event.type === 'cognition.failed').length, 1);
});

test('over-reserved usage accumulates toward the daily budget and stops new requests when it runs out', async (t) => {
  const { storage, clock, kernel, session } = setup();
  t.after(() => storage.close());
  const daily = { ...limits, totalOutputTokens: 1_000, dailyOutputTokens: 500 };
  // 第一次认知：预留 100，实际 450，认知照常完成
  await runCognition(storage, session, () => clock.now(), new AbortController().signal, {
    provider: overrunProvider(350), prompt: 'Summarize.', tokenBudget: daily,
  });
  // 第二次认知：450 + 预留 100 > 日上限 500，预留被拒，按日预算耗尽处理（自主循环会推迟到次日）
  await assert.rejects(runCognition(storage, session, () => clock.now(), new AbortController().signal, {
    provider: overrunProvider(0), prompt: 'Summarize.', tokenBudget: daily,
  }), BudgetExhaustedError);
  // 第二天额度恢复
  clock.advance(86_400_000);
  const budget = new ModelBudget(storage, overrunProvider(0), kernel.claim(), () => clock.now(), daily);
  assert.doesNotThrow(() => budget.dispatch({ dispatchId: newId(), modelProfileId: profile.id, inputTokens: 500, maxOutputTokens: 100 }));
});

test('the lab budget allows 262,144 profile units of input per request', () => {
  assert.equal(labModelBudget.maxInputTokens, 262_144);
  assert.equal(labModelBudget.maxOutputTokens, 8_192);
});
