// 用确定性的假模型重新录制 cassette（不联网、不花钱）。
// 用法：node examples/repo-patrol/record-cassettes.ts [--dir <cassettes>]
//   先清空目标目录再录；工具真实执行在 fixtures/acme-repo 上，模型响应由 fake-model.ts 生成。
//   测试会在临时目录重录一遍并与仓库里的 cassettes/ 逐字节比较，所以改了假模型、工具或提示词之后要重跑本脚本。
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { defaultCassettes, runPatrol } from './agent.ts';
import { fakeModelFetch } from './fake-model.ts';

/** 录一遍完整巡检；只写成功响应（replay-or-record），每个模型请求一个文件 */
export async function recordCassettes(dir: string): Promise<{ status: string; files: string[] }> {
  rmSync(dir, { recursive: true, force: true });
  const work = mkdtempSync(join(tmpdir(), 'perennis-repo-patrol-record-'));
  try {
    const { result } = await runPatrol({
      database: join(work, 'agent.sqlite'), outDir: work, cassettes: { dir, mode: 'replay-or-record' }, transport: fakeModelFetch,
    });
    return { status: result.status, files: readdirSync(dir).sort() };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { dir: { type: 'string' } } });
  const { status, files } = await recordCassettes(values.dir ?? defaultCassettes);
  process.stdout.write(`recording run ${status}; ${files.length} cassette files\n`);
  if (status !== 'completed') process.exitCode = 1;
}
