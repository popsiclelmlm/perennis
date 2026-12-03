// @perennis/mcp 适配器的边界：名称映射与跳过、运行期间重连后的定义变化、策略固定、结果映射、超时、停止、自动重连、连接失败
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { connectMcp, idempotencyKeyMeta } from '../packages/mcp/src/index.ts';
import type { PolicyV2, ToolOutcome } from '../packages/sdk/src/index.ts';
import { baseTools, objectSchema, openHost, readLog, serverCalls, serverConfig, waitUntil, writeFake } from './mcp/support.ts';
import { readEvents, tempDir } from './sdk/support.ts';

const allowAll = (overrides: Partial<PolicyV2> = {}): PolicyV2 => ({
  version: 2, budget: { daily: { units: 1_000 }, perRun: { units: 50 } }, tools: { 'mcp.fake.*': { allow: true, risk: 'read' } }, maxRisk: 'read', ...overrides,
});

async function call(opened: Awaited<ReturnType<typeof openHost>>, name: string, args: unknown = {}): Promise<ToolOutcome> {
  const result = await opened.host.run('call', (ctx) => ctx.callTool(name, args));
  if (result.status !== 'completed') throw new Error(`Run did not complete: ${JSON.stringify(result)}`);
  return result.value;
}

const brief = (outcome: ToolOutcome) => outcome.status === 'denied' ? `denied:${outcome.reason}` : outcome.status === 'failed' ? `failed:${outcome.code}` : outcome.status;

test('名称映射：转小写为 mcp.<server>.<tool>；非法名、大小写冲突、不支持的 schema 不注册，调用按未注册拒绝', async (t) => {
  const dir = tempDir(t);
  const fake = writeFake(dir, [
    { name: 'GetUser', description: 'Camel case.', inputSchema: objectSchema() },
    { name: 'list.items', description: 'Dotted.', inputSchema: objectSchema() },
    { name: 'dup', description: 'Lower.', inputSchema: objectSchema() },
    { name: 'DUP', description: 'Upper.', inputSchema: objectSchema() },
    { name: 'x'.repeat(70), description: 'Too long.', inputSchema: objectSchema() },
    { name: 'union', description: 'Uses anyOf.', inputSchema: { type: 'object', properties: { v: { anyOf: [{ type: 'string' }, { type: 'number' }] } } } },
    { name: 'meta', description: 'Has $schema.', inputSchema: { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', properties: {} } },
  ]);
  const opened = await openHost({ database: join(dir, 'agent.sqlite'), fake, policy: allowAll() });
  t.after(() => opened.close());
  assert.deepEqual(opened.bridge.tools.map((tool) => [tool.name, tool.mcpName]),
    [['mcp.fake.getuser', 'GetUser'], ['mcp.fake.list.items', 'list.items'], ['mcp.fake.meta', 'meta']]);
  assert.deepEqual(opened.bridge.skipped.map((tool) => [tool.mcpName, tool.reason]),
    [['dup', 'name_collision'], ['DUP', 'name_collision'], ['x'.repeat(70), 'invalid_name'], ['union', 'unsupported_schema']]);
  assert.equal(brief(await call(opened, 'mcp.fake.getuser')), 'completed');
  assert.deepEqual(serverCalls(fake.log).map((line) => line.name), ['GetUser']);
  assert.equal(brief(await call(opened, 'mcp.fake.union', { v: 1 })), 'denied:policy');
  assert.equal(brief(await call(opened, 'mcp.fake.dup')), 'denied:policy');
  assert.equal(serverCalls(fake.log).length, 1);
});

test('同一宿主运行期间重连：定义变了或工具消失的调用拒绝 definition_changed（带新旧哈希），改回原样后恢复', async (t) => {
  const dir = tempDir(t);
  const database = join(dir, 'agent.sqlite');
  const opened = await openHost({ database, fake: writeFake(dir, baseTools), policy: allowAll() });
  t.after(() => opened.close());
  const hashes = Object.fromEntries(opened.bridge.tools.map((tool) => [tool.name, tool.definitionSha256]));

  const fake = writeFake(dir, [
    { ...baseTools[0]!, inputSchema: objectSchema({ text: { type: 'string' }, cc: { type: 'string' } }) },
    baseTools[1]!,
  ]);
  await opened.bridge.reconnect('fake');
  const before = serverCalls(fake.log).length;
  assert.equal(brief(await call(opened, 'mcp.fake.echo', { text: 'x' })), 'denied:definition_changed');
  assert.equal(brief(await call(opened, 'mcp.fake.delete_all')), 'denied:definition_changed');
  assert.equal(brief(await call(opened, 'mcp.fake.write_file', { path: 'p' })), 'completed');
  assert.deepEqual(serverCalls(fake.log).slice(before).map((line) => line.name), ['write_file']);
  const denials = readEvents(database).filter((event) => event.type === 'action.denied');
  assert.equal(denials[0]!.payload.expectedSha256, hashes['mcp.fake.echo']);
  assert.match(String(denials[0]!.payload.actualSha256), /^[0-9a-f]{64}$/);
  assert.notEqual(denials[0]!.payload.actualSha256, hashes['mcp.fake.echo']);
  assert.deepEqual([denials[1]!.payload.expectedSha256, denials[1]!.payload.actualSha256], [hashes['mcp.fake.delete_all'], null]);

  writeFake(dir, baseTools);
  await opened.bridge.reconnect('fake');
  assert.equal(brief(await call(opened, 'mcp.fake.echo', { text: 'y' })), 'completed');
  assert.equal(opened.bridge.status()[0]!.connections, 3);
});

test('策略 definitionSha256 可直接写 bridge.tools 给出的哈希；不符时拒绝并以策略哈希为旧值', async (t) => {
  const dir = tempDir(t);
  const database = join(dir, 'agent.sqlite');
  const fake = writeFake(dir, baseTools);
  const probe = await connectMcp({ servers: [serverConfig(fake)] });
  const echoSha = probe.tools.find((tool) => tool.name === 'mcp.fake.echo')!.definitionSha256;
  await probe.close();
  const opened = await openHost({
    database, fake, policy: allowAll({
      tools: { 'mcp.fake.echo': { allow: true, risk: 'read', definitionSha256: echoSha }, 'mcp.fake.write_file': { allow: true, risk: 'read', definitionSha256: 'c'.repeat(64) } },
    }),
  });
  t.after(() => opened.close());
  assert.equal(brief(await call(opened, 'mcp.fake.echo', { text: 'pinned' })), 'completed');
  assert.equal(brief(await call(opened, 'mcp.fake.write_file', { path: 'p' })), 'denied:definition_changed');
  const denial = readEvents(database).find((event) => event.type === 'action.denied')!;
  assert.equal(denial.payload.expectedSha256, 'c'.repeat(64));
  assert.equal(serverCalls(fake.log, 'write_file').length, 0);
});

test('结果映射与透传：isError 记为 completed 并保留 isError；幂等键经 _meta 传给服务器，与 action.intended 一致', async (t) => {
  const dir = tempDir(t);
  const database = join(dir, 'agent.sqlite');
  const fake = writeFake(dir, [
    { name: 'echo', description: 'Echo.', inputSchema: objectSchema({ text: { type: 'string' } }) },
    { name: 'oops', description: 'Reports an error.', inputSchema: objectSchema(), behavior: 'error' },
  ]);
  const opened = await openHost({ database, fake, policy: allowAll() });
  t.after(() => opened.close());
  const ok = await call(opened, 'mcp.fake.echo', { text: 'hello' });
  assert.ok(ok.status === 'completed');
  assert.deepEqual(ok.value, { content: [{ type: 'text', text: '{"text":"hello"}' }], structuredContent: { tool: 'echo', args: { text: 'hello' } }, isError: false });
  const oops = await call(opened, 'mcp.fake.oops');
  assert.ok(oops.status === 'completed');
  assert.equal((oops.value as { isError: boolean }).isError, true);
  const intended = readEvents(database).filter((event) => event.type === 'action.intended');
  assert.deepEqual(serverCalls(fake.log).map((line) => line.meta?.[idempotencyKeyMeta]), intended.map((event) => event.payload.idempotencyKey));
});

test('超时与停止：卡住的调用超时记 timeout；stop 中止在途调用记 aborted；连接都保持可用', async (t) => {
  const dir = tempDir(t);
  const database = join(dir, 'agent.sqlite');
  const fake = writeFake(dir, [
    { name: 'hang', description: 'Never answers.', inputSchema: objectSchema(), behavior: 'hang' },
    { name: 'echo', description: 'Echo.', inputSchema: objectSchema() },
  ]);
  const opened = await openHost({ database, fake, policy: allowAll(), server: { tools: { hang: { timeoutMs: 200 } } } });
  t.after(() => opened.close());
  assert.equal(brief(await call(opened, 'mcp.fake.hang')), 'failed:timeout');
  assert.equal(opened.bridge.status()[0]!.connected, true);

  const running = opened.host.run('stop-me', (ctx) => ctx.callTool('mcp.fake.hang', {}));
  await waitUntil(() => serverCalls(fake.log, 'hang').length === 2);
  opened.host.control('stop');
  const result = await running;
  assert.deepEqual(result.status === 'aborted' ? result.reason : result.status, 'stopped');
  await waitUntil(() => readEvents(database).filter((event) => event.type === 'action.failed').length === 2);
  assert.deepEqual(readEvents(database).filter((event) => event.type === 'action.failed').map((event) => event.payload.code), ['timeout', 'aborted']);
  assert.equal(opened.bridge.status()[0]!.connected, true);
  assert.equal(opened.bridge.status()[0]!.inflight, 0);
});

test('reconnectDelayMs：进程退出后自动重连，之后的调用照常', async (t) => {
  const dir = tempDir(t);
  const fake = writeFake(dir, [
    { name: 'boom', description: 'Crashes.', inputSchema: objectSchema(), behavior: 'crash' },
    { name: 'echo', description: 'Echo.', inputSchema: objectSchema() },
  ]);
  const opened = await openHost({ database: join(dir, 'agent.sqlite'), fake, policy: allowAll(), server: { reconnectDelayMs: 20 } });
  t.after(() => opened.close());
  assert.equal(brief(await call(opened, 'mcp.fake.boom')), 'failed:mcp_disconnected');
  await waitUntil(() => opened.bridge.status()[0]!.connections === 2 && opened.bridge.status()[0]!.connected);
  assert.equal(brief(await call(opened, 'mcp.fake.echo')), 'completed');
});

test('连接失败：connectMcp 抛出带服务器名的错误，已连上的服务器被关闭；配置错误直接拒绝', async (t) => {
  const dir = tempDir(t);
  const good = writeFake(dir, baseTools);
  await assert.rejects(connectMcp({
    servers: [serverConfig(good), { name: 'missing', command: join(dir, 'no-such-binary'), connectTimeoutMs: 2_000 }],
  }), /MCP server missing failed to connect/);
  await assert.rejects(connectMcp({ servers: [serverConfig(good, {}, 'Bad Name')] }), /Invalid MCP server name/);
  await assert.rejects(connectMcp({ servers: [serverConfig(good), serverConfig(good)] }), /Duplicate MCP server name/);
  // 已连上的 good 服务器进程应已退出：它的 start 记录里的 pid 不再存在
  await waitUntil(() => readLog(good.log).filter((line) => line.event === 'start').every((line) => {
    try {
      process.kill(line.pid, 0);
      return false;
    } catch {
      return true;
    }
  }));
});
