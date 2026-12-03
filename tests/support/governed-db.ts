// 造一个有代表性的 SDK 库：一次完成的运行（模型 + 工具），一次含拒绝和失败的运行
import { join } from 'node:path';
import { runMinimal } from '../../examples/minimal/main.ts';
import { createAgentHost } from '../../packages/sdk/src/index.ts';
import { policy, probe } from '../sdk/support.ts';

export interface GovernedDb {
  database: string;
  runIds: string[];
}

export async function governedDb(dir: string): Promise<GovernedDb> {
  const database = join(dir, 'governed.sqlite');
  const first = await runMinimal(database);
  if (first.status !== 'completed') throw new Error(`minimal example ended with ${first.status}`);
  // 第二个宿主沿用同一个库和身份：一次放行、一次未列出被拒、一次工具抛错
  const host = createAgentHost({
    database, identity: 'minimal-example',
    policy: policy({ tools: { probe: { allow: true }, flaky: { allow: true } }, budget: { daily: { units: 1_000 }, perRun: { units: 10 } } }),
  });
  host.registerTool(probe());
  host.registerTool(probe({ name: 'flaky', description: 'Always fails.' }, async () => { throw new Error('upstream http://example.invalid/ down'); }));
  host.registerTool(probe({ name: 'shell.exec', description: 'Not in the policy.' }));
  const runIds: string[] = [];
  try {
    await host.start();
    const result = await host.run('mixed-outcomes', async (ctx) => {
      runIds.push(ctx.runId);
      await ctx.callTool('probe', { n: 1 });
      await ctx.callTool('shell.exec', { n: 2 });
      await ctx.callTool('flaky', {});
      ctx.record('app.note', { link: 'https://example.invalid/report' });
    });
    if (result.status !== 'completed') throw new Error(`mixed run ended with ${result.status}`);
  } finally {
    await host.close();
  }
  return { database, runIds };
}
