// 仓库巡检示例的命令行入口。
// 用法：node examples/repo-patrol/main.ts [--out <dir>] [--db <file>] [--repo <dir>] [--restart-stopped]
//   缺省：巡检 fixtures/acme-repo，模型响应从 cassettes/ 严格回放（不联网），报告写到临时目录并打印路径
//   退出码：0 = 运行完成且报告通过校验；1 = 运行未完成或报告不通过
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { defaultRepo, runPatrol } from './agent.ts';
import { validateReportFile } from './validate-report.ts';

const { values } = parseArgs({
  options: {
    out: { type: 'string' }, db: { type: 'string' }, repo: { type: 'string' }, 'restart-stopped': { type: 'boolean' },
  },
});
const outDir = values.out ?? mkdtempSync(join(tmpdir(), 'perennis-repo-patrol-'));
const database = values.db ?? join(outDir, 'agent.sqlite');
const repo = values.repo ?? defaultRepo;

// NODE_OPTIONS（例如测试装的断网钩子）也传给 MCP 服务器进程；SDK 缺省只给子进程一组安全的环境变量
const { result, paths } = await runPatrol({
  database, outDir, repo, restartStopped: values['restart-stopped'] === true,
  ...(process.env.NODE_OPTIONS ? { mcpEnv: { NODE_OPTIONS: process.env.NODE_OPTIONS } } : {}),
});

if (result.status !== 'completed') {
  process.stdout.write(`patrol ${result.status}${'reason' in result ? `: ${result.reason}` : ''}${'error' in result ? `: ${result.error}` : ''}\n`);
  process.exitCode = 1;
} else {
  const report = result.value;
  const check = validateReportFile(paths.report, { repo, database });
  process.stdout.write([
    `patrol completed: ${report.findings.length} findings, ${report.denied.length} calls blocked by policy, ${report.failed.length} failed`,
    `report: ${paths.report}`,
    check.ok ? 'validator: ok' : `validator: ${check.errors.length} errors\n${check.errors.map((error) => `  ${error}`).join('\n')}`,
    '',
  ].join('\n'));
  if (!check.ok) process.exitCode = 1;
}
