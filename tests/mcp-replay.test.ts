// MCP 工具的崩溃恢复：宿主在 MCP 调用在途时被 kill -9；接管后按工具声明的 idempotent 决定是否重放，缺省只报告
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { VirtualClock } from '../packages/kernel/src/index.ts';
import { idempotencyKeyMeta } from '../packages/mcp/src/index.ts';
import type { McpServerConfig } from '../packages/mcp/src/index.ts';
import type { PolicyV2 } from '../packages/sdk/src/index.ts';
import type { McpChildConfig } from './fault/mcp-child.ts';
import { objectSchema, openHost, serverCalls, serverConfig, startAt, writeFake } from './mcp/support.ts';
import { query, readEvents, tempDir } from './sdk/support.ts';

const childScript = fileURLToPath(new URL('./fault/mcp-child.ts', import.meta.url));
const policy: PolicyV2 = {
  version: 2, budget: { daily: { units: 100 }, perRun: { units: 10 } }, tools: { 'mcp.fake.*': { allow: true, risk: 'medium' } }, maxRisk: 'medium',
};
const tools = (behavior: 'hang' | 'echo') => ['upsert', 'send_mail'].map((name) => ({
  name, description: `Tool ${name}.`, inputSchema: objectSchema({ id: { type: 'string' } }), behavior,
  // 注解声称两者都幂等：不影响是否重放，只认适配器配置
  annotations: { idempotentHint: true },
}));
const server = (fake: ReturnType<typeof writeFake>): McpServerConfig => serverConfig(fake, { tools: { upsert: { idempotent: true } } });

function crashChild(config: McpChildConfig): Promise<{ signal: NodeJS.Signals | null; stderr: string }> {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', childScript, JSON.stringify(config)], { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);
  return new Promise((resolve) => child.on('exit', (_code, signal) => {
    clearTimeout(timer);
    resolve({ signal, stderr });
  }));
}

for (const replayIdempotent of [true, false]) {
  test(`MCP 调用在途时宿主 kill -9：replayIdempotent=${replayIdempotent}，${replayIdempotent ? '幂等工具用原幂等键重放一次，非幂等只报告' : '全部只报告不重放'}`, async (t) => {
    const dir = tempDir(t);
    const database = join(dir, 'agent.sqlite');
    const fake = writeFake(dir, tools('hang'));
    const crashed = await crashChild({
      db: database, startAt, policy, server: server(fake), log: fake.log, replayIdempotent,
      calls: [{ tool: 'mcp.fake.upsert', args: { id: 'r1' } }, { tool: 'mcp.fake.send_mail', args: { id: 'm1' } }],
    });
    assert.equal(crashed.signal, 'SIGKILL', crashed.stderr);
    const intended = readEvents(database).filter((event) => event.type === 'action.intended');
    assert.equal(intended.length, 2);
    assert.equal(serverCalls(fake.log).length, 2);

    // 接管：服务器换成正常返回的版本（工具定义不变，哈希一致）
    writeFake(dir, tools('echo'));
    const opened = await openHost({
      database, fake, policy, server: { tools: { upsert: { idempotent: true } } },
      host: { replayIdempotent }, clock: new VirtualClock(startAt + 60_000),
    });
    t.after(() => opened.close());
    assert.equal(opened.host.status().indeterminateActions, 2);

    const events = readEvents(database);
    const indeterminate = events.filter((event) => event.type === 'action.indeterminate');
    assert.deepEqual(indeterminate.map((event) => [event.payload.tool, event.payload.idempotent]).sort(),
      [['mcp.fake.send_mail', false], ['mcp.fake.upsert', true]]);
    const calls = serverCalls(fake.log);
    const upsert = intended.find((event) => event.payload.tool === 'mcp.fake.upsert')!;
    if (replayIdempotent) {
      // upsert 收到两次、幂等键相同；send_mail 只有崩溃前那一次
      assert.deepEqual(calls.map((line) => line.name).sort(), ['send_mail', 'upsert', 'upsert']);
      const keys = calls.filter((line) => line.name === 'upsert').map((line) => line.meta?.[idempotencyKeyMeta]);
      assert.deepEqual(keys, [upsert.payload.idempotencyKey, upsert.payload.idempotencyKey]);
      const replay = events.filter((event) => event.type === 'action.intended' && event.payload.replayOf !== undefined);
      assert.deepEqual(replay.map((event) => [event.payload.tool, event.payload.replayOf]), [['mcp.fake.upsert', upsert.id]]);
      assert.equal(events.filter((event) => event.type === 'action.completed').length, 1);
    } else {
      assert.equal(calls.length, 2);
      assert.equal(events.filter((event) => event.type === 'action.intended').length, 2);
    }
    assert.equal(query(database, 'SELECT 1 FROM resource_leases WHERE actual IS NULL').length, 0);
  });
}
