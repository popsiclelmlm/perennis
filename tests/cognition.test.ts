import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { readGoals, recordObservation, runRuntime } from '../apps/runtime/src/runtime.ts';
import { LifeKernel, VirtualClock } from '../packages/kernel/src/index.ts';
import { PiCognitionProvider } from '../packages/providers/src/index.ts';
import { RetryableCognitionError } from '../packages/protocol/src/index.ts';
import type { CognitionProvider } from '../packages/protocol/src/index.ts';
import { Storage } from '../packages/storage/src/index.ts';

const toolName = 'read_runtime_status';
const baseUrl = 'http://127.0.0.1:3425';

function completion(delta: object, finishReason: 'tool_calls' | 'stop') {
  const chunk = {
    id: 'chatcmpl-fixture',
    model: 'fixture-model',
    object: 'chat.completion.chunk',
    choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: finishReason }],
  };
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

function toolCall(name: string, args: object, id = `call_${name}`) {
  return completion({ tool_calls: [{
    index: 0,
    id,
    type: 'function',
    function: { name, arguments: JSON.stringify(args) },
  }] }, 'tool_calls');
}

test('Pi obeys Perennis tool permissions and charges a budget unit per gateway request', async (t) => {
  const clock = new VirtualClock();
  const storage = new Storage(':memory:');
  t.after(() => storage.close());
  const kernel = new LifeKernel(storage, clock);
  kernel.initialize('perennis-pi-test', 4);
  const provider = new PiCognitionProvider({ gatewayUrl: baseUrl, modelId: 'fixture-model' });
  let responses = 0;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(String(input), `${baseUrl}/v1/chat/completions`);
    assert.equal(init?.redirect, 'error');
    assert.equal(typeof init?.body, 'string');
    const request = JSON.parse(String(init?.body));
    assert.equal(request.model, 'fixture-model');
    responses += 1;
    const toolResult = request.messages.findLast((message: { role: string }) => message.role === 'tool');
    if (toolResult) {
      assert.equal(toolResult.tool_call_id, `call_${toolName}`);
      if (responses === 2) {
        assert.deepEqual(JSON.parse(toolResult.content), { id: 'perennis-pi-test', lifecycle: 'ACTIVE', mode: 'running' });
        return completion({ content: 'perennis-pi-test' }, 'stop');
      }
      assert.match(toolResult.content, /Capability is denied/);
      return completion({ content: 'DENIED' }, 'stop');
    }
    assert.equal(request.tools[0].function.name, toolName);
    return toolCall(toolName, {});
  });

  await runRuntime(storage, { clock, cognition: {
    provider,
    prompt: 'Read runtime status.',
    allowRuntimeStatus: true,
    onResult: (result) => {
      assert.equal(result.text, 'perennis-pi-test');
      assert.equal(result.modelRequests, 2);
      assert.deepEqual(result.tools.map((tool) => tool.status), ['completed']);
    },
  } });
  await runRuntime(storage, { clock, cognition: {
    provider,
    prompt: 'Read runtime status.',
    onResult: (result) => {
      assert.equal(result.text, 'DENIED');
      assert.equal(result.modelRequests, 2);
      assert.deepEqual(result.tools.map((tool) => tool.status), ['denied']);
    },
  } });
  await assert.rejects(runRuntime(storage, { clock, cognition: {
    provider,
    prompt: 'Read runtime status.',
    onResult: () => assert.fail('Exhausted budget should block the request'),
  } }), /Daily budget is exhausted/);

  const events = storage.readEvents();
  const completed = events.filter((event) => event.type === 'action.completed');
  const denied = events.filter((event) => event.type === 'action.denied');
  assert.equal(responses, 4);
  assert.equal(events.filter((event) => event.type === 'resource.settled').length, 4);
  assert.equal(completed.length, 1);
  assert.equal(denied.length, 1);
  assert.notEqual(completed[0].correlationId, denied[0].correlationId);
  assert.equal(kernel.status().runtimeOnline, false);
  assert.equal(kernel.status().lifecycle, 'IDLE');
});

test('the daemon turns an observation into an evidence-backed goal and processes it once', { timeout: 3_000 }, async (t) => {
  const clock = new VirtualClock();
  const directory = mkdtempSync(join(tmpdir(), 'perennis-autonomy-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'runtime.sqlite');
  let storage = new Storage(path, { create: true });
  const kernel = new LifeKernel(storage, clock);
  kernel.initialize('perennis-observed', 8);
  kernel.control('pause');
  const observation = recordObservation(storage, 'The identity baseline is missing.', clock.now());
  const provider = new PiCognitionProvider({ gatewayUrl: baseUrl, modelId: 'fixture-model' });
  let requests = 0;
  const title = 'Establish the runtime identity baseline';
  t.mock.method(globalThis, 'fetch', async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    const lastTool = body.messages.findLast((message: { role: string }) => message.role === 'tool');
    requests += 1;
    switch (requests) {
      case 1:
        assert.ok(JSON.stringify(body.messages).includes('The identity baseline is missing.'));
        return toolCall(toolName, {});
      case 2:
        assert.match(lastTool.content, /accepted goal is required/);
        return toolCall('propose_goal', { title, rationale: 'Read the authoritative local state.', capability: toolName });
      case 3:
        assert.equal(JSON.parse(lastTool.content).status, 'accepted');
        return toolCall(toolName, {}, 'call_verified_status');
      case 4:
        assert.equal(JSON.parse(lastTool.content).id, 'perennis-observed');
        return completion({ content: 'Identity baseline verified.' }, 'stop');
      default:
        return assert.fail('The completed observation was replayed');
    }
  });

  const trace = () => storage.readEvents().filter((event) => event.correlationId === observation.id && event.source !== 'resource');
  const autonomy = { provider, allowRuntimeStatus: true };
  let stop = new AbortController();
  let running = runRuntime(storage, { clock, signal: stop.signal, autonomy });
  const advance = async () => {
    clock.advance(250);
    await setImmediate();
  };
  try {
    await advance();
    await advance();
    assert.equal(requests, 0);
    kernel.control('resume');
    for (let tick = 0; tick < 20 && !trace().some((event) => event.type === 'cognition.completed'); tick += 1) {
      await advance();
    }
    const events = trace();
    assert.deepEqual(events.map((event) => event.type), [
      'perception.observed', 'cognition.requested', 'action.denied', 'goal.proposed', 'goal.accepted',
      'action.completed', 'goal.completed', 'experience.recorded', 'cognition.completed',
    ]);
    const [proposal, accepted, action, completed, experience] = events.slice(3, 8);
    assert.equal(accepted.causationId, proposal.id);
    assert.equal(completed.causationId, action.id);
    assert.equal(experience.causationId, completed.id);
    const goal = storage.db.prepare('SELECT title, status, evidence_event_id FROM goals').get();
    assert.equal(goal?.title, title);
    assert.equal(goal?.status, 'completed');
    assert.equal(goal?.evidence_event_id, action.id);
    assert.equal(kernel.status().lifecycle, 'IDLE');

    stop.abort();
    await running;
    storage.close();
    storage = new Storage(path);
    stop = new AbortController();
    running = runRuntime(storage, { clock, signal: stop.signal, autonomy, restartStopped: true });
    await advance();
    await advance();
    assert.deepEqual(trace(), events);
    assert.equal(requests, 4);
  } finally {
    stop.abort();
    await running;
    storage.close();
  }
});

test('Pi can read only the active file observation and Perennis attaches version evidence to the goal', { timeout: 3_000 }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'perennis-file-cognition-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'baseline.md');
  writeFileSync(file, 'Initial baseline');
  const content = 'Revised baseline content';
  const clock = new VirtualClock();
  const storage = new Storage(':memory:');
  new LifeKernel(storage, clock).initialize('perennis-file-cognition', 8);
  const provider = new PiCognitionProvider({ gatewayUrl: baseUrl, modelId: 'fixture-model' });
  const capability = 'read_observed_file';
  const observations = () => storage.readEvents().filter((event) => event.source === 'file.sensor');
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async (_input: RequestInfo | URL, init?: RequestInit) => {
    const request = JSON.parse(String(init?.body));
    const toolResult = request.messages.findLast((message: { role: string }) => message.role === 'tool');
    const observation = observations()[0];
    requests += 1;
    switch (requests) {
      case 1:
        assert.ok(JSON.stringify(request.messages).includes(observation.id));
        assert.ok(!JSON.stringify(request.messages).includes(content));
        return toolCall('propose_goal', { title: 'Verify updated baseline', rationale: 'A new version was sensed.', capability });
      case 2:
        assert.equal(JSON.parse(toolResult.content).status, 'accepted');
        return toolCall(capability, { observationId: 'another-observation' }, 'call_wrong_observation');
      case 3:
        assert.match(toolResult.content, /must match the active file observation/);
        return toolCall(capability, { observationId: observation.id }, 'call_right_observation');
      case 4:
        assert.equal(JSON.parse(toolResult.content).content, content);
        return completion({ content: 'Verified the exact version.' }, 'stop');
      default:
        return assert.fail('The unchanged file woke Pi again');
    }
  });

  const stop = new AbortController();
  const running = runRuntime(storage, { clock, signal: stop.signal, autonomy: { provider },
    files: { workspace: directory, paths: ['baseline.md'] } });
  const advance = async () => {
    clock.advance(1_000);
    await setImmediate();
  };
  try {
    await advance();
    assert.equal(requests, 0);
    writeFileSync(file, content);
    for (let tick = 0; tick < 8 && !storage.readEvents().some((event) => event.type === 'cognition.completed'); tick += 1) {
      await advance();
    }
    await advance();
    await advance();
    assert.equal(observations().length, 1);
    assert.equal(requests, 4);
    const observation = observations()[0];
    const trace = storage.readEvents().filter((event) => event.correlationId === observation.id && event.source !== 'resource');
    assert.deepEqual(trace.map((event) => event.type), [
      'perception.observed', 'cognition.requested', 'goal.proposed', 'goal.accepted', 'action.denied',
      'action.completed', 'goal.completed', 'experience.recorded', 'cognition.completed',
    ]);
    const action = trace.find((event) => event.type === 'action.completed')!;
    assert.equal(trace.find((event) => event.type === 'goal.completed')?.causationId, action.id);
    assert.ok(!JSON.stringify(trace).includes(content));
  } finally {
    stop.abort();
    await running;
    storage.close();
  }
});

test('a temporary gateway failure retries the same goal after backoff and exhausted budget blocks new dispatches',
  { timeout: 3_000 }, async (t) => {
    const storage = new Storage(':memory:');
    const clock = new VirtualClock();
    new LifeKernel(storage, clock).initialize('perennis-retry-test', 4);
    const observation = recordObservation(storage, 'The monitored runtime identity is missing.', clock.now());
    const provider = new PiCognitionProvider({ gatewayUrl: baseUrl, modelId: 'fixture-model' });
    let requests = 0;
    let acceptedId: string | undefined;
    t.mock.method(globalThis, 'fetch', async (_input: RequestInfo | URL, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body));
      requests += 1;
      switch (requests) {
        case 1:
          return toolCall('propose_goal', { title: 'Recover runtime identity', rationale: 'The baseline is absent.', capability: toolName });
        case 2:
          acceptedId = readGoals(storage)[0].id;
          return Response.json({ error: { message: 'temporarily unavailable' } }, { status: 503 });
        case 3:
          assert.ok(acceptedId && JSON.stringify(request.messages).includes(acceptedId));
          assert.deepEqual(request.tools.map((tool: { function: { name: string } }) => tool.function.name), [toolName]);
          return toolCall(toolName, {});
        case 4:
          return completion({ content: 'Runtime verified.' }, 'stop');
        default:
          return assert.fail('Perennis dispatched after the daily budget was exhausted');
      }
    });
    const stop = new AbortController();
    const running = runRuntime(storage, { clock, signal: stop.signal, autonomy: { provider, allowRuntimeStatus: true } });
    const trace = () => storage.readEvents().filter((event) => event.correlationId === observation.id);
    try {
      await setImmediate();
      assert.equal(requests, 2);
      const pending = readGoals(storage)[0];
      assert.equal(pending.id, acceptedId);
      assert.equal(pending.status, 'accepted');
      assert.equal(pending.work.failures, 1);
      assert.equal(pending.work.lastError, 'gateway_http_503');
      assert.equal(pending.work.availableAt, 1_000);
      assert.equal(trace().filter((event) => event.type === 'autonomy.retry_scheduled').length, 1);
      clock.advance(750);
      await setImmediate();
      assert.equal(requests, 2);
      clock.advance(250);
      await setImmediate();
      const completed = readGoals(storage, acceptedId)[0];
      assert.equal(completed.id, pending.id);
      assert.equal(completed.status, 'completed');
      assert.equal(completed.work.attempts, 2);
      assert.equal(completed.origin.eventId, observation.id);
      assert.equal(completed.evidence?.type, 'action.completed');
      assert.equal(trace().filter((event) => event.type === 'goal.accepted').length, 1);
      assert.equal(trace().filter((event) => event.type === 'goal.resumed').length, 1);
      assert.equal(trace().filter((event) => event.type === 'action.completed').length, 1);

      const next = recordObservation(storage, 'A second observation was queued.', clock.now());
      clock.advance(250);
      await setImmediate();
      const blocked = storage.readEvents().filter((event) => event.correlationId === next.id);
      assert.deepEqual(blocked.map((event) => event.type), ['perception.observed', 'autonomy.deferred']);
      assert.equal(requests, 4);
    } finally {
      stop.abort();
      await running;
      storage.close();
    }
  });

test('pause and resume fence a stale action and stop aborts the current request without spending a retry',
  { timeout: 3_000 }, async (t) => {
    const storage = new Storage(':memory:');
    const clock = new VirtualClock();
    const kernel = new LifeKernel(storage, clock);
    kernel.initialize('perennis-control-test', 8);
    recordObservation(storage, 'The runtime status is unknown.', clock.now());
    const provider = new PiCognitionProvider({ gatewayUrl: baseUrl, modelId: 'fixture-model' });
    let requests = 0;
    let releaseStale: ((response: Response) => void) | undefined;
    let inFlight: AbortSignal | null | undefined;
    t.mock.method(globalThis, 'fetch', async (_input: RequestInfo | URL, init?: RequestInit) => {
      requests += 1;
      if (requests === 1) {
        return toolCall('propose_goal', { title: 'Confirm status', rationale: 'The local status is missing.', capability: toolName });
      }
      if (requests === 2) return new Promise<Response>((resolve) => { releaseStale = resolve; });
      assert.equal(requests, 3);
      inFlight = init?.signal;
      assert.ok(inFlight);
      const signal = inFlight;
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });
    const cancel = new AbortController();
    const running = runRuntime(storage, { clock, signal: cancel.signal, autonomy: { provider, allowRuntimeStatus: true } });
    try {
      await setImmediate();
      assert.ok(releaseStale);
      const id = readGoals(storage)[0].id;
      kernel.control('pause');
      kernel.control('resume');
      releaseStale(toolCall(toolName, {}));
      await setImmediate();
      assert.equal(requests, 2);
      assert.equal(storage.readEvents().filter((event) => event.type === 'action.completed').length, 0);
      assert.equal(readGoals(storage, id)[0].work.lastError, 'control_interruption');
      clock.advance(250);
      await setImmediate();
      assert.equal(requests, 3);
      assert.ok(inFlight);
      kernel.control('stop');
      assert.equal(readGoals(storage, id)[0].work.lastError, 'control_interruption');
      clock.advance(1_000);
      await running;
      assert.equal(inFlight.aborted, true);
      const pending = readGoals(storage, id)[0];
      assert.equal(pending.status, 'accepted');
      assert.equal(pending.work.failures, 0);
      assert.equal(pending.work.lastError, 'control_interruption');
      assert.equal(pending.evidence, null);
      assert.equal(kernel.status().lifecycle, 'STOPPED');
    } finally {
      cancel.abort();
      await running;
      storage.close();
    }
  });

test('persistent transient failures stop after two retries', { timeout: 3_000 }, async () => {
  const storage = new Storage(':memory:');
  const clock = new VirtualClock();
  const kernel = new LifeKernel(storage, clock);
  kernel.initialize('perennis-retry-limit', 8);
  const observation = recordObservation(storage, 'An observation needs assessment.', clock.now());
  const requests: number[] = [];
  const provider: CognitionProvider = {
    modelId: 'fixture-model',
    async reason(request) {
      request.beforeModelRequest();
      requests.push(clock.now());
      throw new RetryableCognitionError('gateway_http_429');
    },
  };
  const stop = new AbortController();
  const running = runRuntime(storage, { clock, signal: stop.signal, autonomy: { provider } });
  try {
    await setImmediate();
    for (let tick = 0; tick < 20; tick += 1) {
      clock.advance(250);
      await setImmediate();
    }
    assert.deepEqual(requests, [0, 1_000, 3_000]);
    const events = storage.readEvents().filter((event) => event.correlationId === observation.id);
    assert.equal(events.filter((event) => event.type === 'autonomy.retry_scheduled').length, 2);
    assert.equal(events.filter((event) => event.type === 'autonomy.failed').length, 1);
    assert.equal(kernel.status().lifecycle, 'IDLE');
  } finally {
    stop.abort();
    await running;
    storage.close();
  }
});
