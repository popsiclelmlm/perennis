// 信息监控示例入口。
//   node examples/info-monitor/main.ts [--scenario baseline|adversarial|<file.json>] [--dir <workdir>] [--record] [--json]
//   缺省：回放 cassettes/<scenario>/，工作目录用临时目录并在结束后删除；所有轮次完成且笔记通过校验时退出 0。
//   --record：用确定性假网关重新生成 cassettes/<scenario>/（先清空），不访问网络、不调用真实模型。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { cassettePath, loadScenario, runScenario, scenarioPath } from './src/scenario.ts';
import type { ScenarioResult } from './src/scenario.ts';

function option(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

export function summarize(result: ScenarioResult): string[] {
  const lines = [`scenario ${result.scenario}`];
  for (const { label, result: run } of result.rounds) {
    if (run.status !== 'completed') {
      lines.push(`  ${label}: ${run.status} ${'reason' in run ? run.reason : run.error}`);
      continue;
    }
    const items = run.value.items.map((item) =>
      `${item.id} (${item.change}, ${item.modelRequests} model requests, ${item.denied} denied, ${item.noted ? 'noted' : 'NOT noted'})`);
    lines.push(`  ${label}: ${items.length ? items.join('; ') : 'no changes'}; unchanged ${run.value.unchanged}`);
  }
  for (const note of result.validation.notes) {
    lines.push(`  ${note.passed ? 'valid' : 'INVALID'} ${note.path}${note.reasons.length ? ` ${note.reasons.join(',')}` : ''} (${note.citations.length} snapshots)`);
  }
  for (const stray of result.validation.strays) lines.push(`  STRAY ${stray}`);
  lines.push(result.ok ? 'ok' : 'FAILED');
  return lines;
}

if (import.meta.main) {
  const name = option('--scenario') ?? 'baseline';
  const file = name.endsWith('.json') ? name : scenarioPath(name);
  const scenario = loadScenario(file);
  const record = process.argv.includes('--record');
  const cassettes = cassettePath(name.endsWith('.json') ? basename(name, '.json') : name);
  if (record) rmSync(cassettes, { recursive: true, force: true });
  const given = option('--dir');
  const dir = given ?? mkdtempSync(join(tmpdir(), 'perennis-info-monitor-'));
  try {
    // 测试用断网守卫（tests/support/no-network.ts）：设置了 PERENNIS_NETWORK_LOG 时把它和 NODE_OPTIONS 转给信息源服务器，
    // 让 MCP 子进程也装上守卫。MCP 客户端缺省只给子进程 HOME、PATH 等安全变量
    const guard = process.env.PERENNIS_NETWORK_LOG;
    const serverEnv = guard ? { PERENNIS_NETWORK_LOG: guard, NODE_OPTIONS: process.env.NODE_OPTIONS ?? '' } : undefined;
    const result = await runScenario({ scenario, dir, cassettes, mode: record ? 'record' : 'replay', ...(serverEnv ? { serverEnv } : {}) });
    process.stdout.write(process.argv.includes('--json')
      ? `${JSON.stringify({ ok: result.ok, rounds: result.rounds, validation: result.validation })}\n`
      : `${summarize(result).join('\n')}\n`);
    if (!result.ok) process.exitCode = 1;
  } finally {
    if (!given) rmSync(dir, { recursive: true, force: true });
  }
}
