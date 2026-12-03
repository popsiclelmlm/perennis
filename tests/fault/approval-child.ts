import { writeFileSync } from 'node:fs';
import { VirtualClock } from '../../packages/kernel/src/index.ts';
import { createAgentHost } from '../../packages/sdk/src/index.ts';
import { policy, probe } from '../sdk/support.ts';

const [database, marker, start] = process.argv.slice(2);
const host = createAgentHost({
  database, identity: 'approval-fixture', clock: new VirtualClock(Number(start)), replayIdempotent: true,
  policy: policy({ tools: { probe: { allow: true, approval: 'required' } } }),
  onApprovalRequested() { writeFileSync(marker, 'requested'); process.kill(process.pid, 'SIGKILL'); },
});
host.registerTool(probe());
await host.start();
await host.run('approval-crash', (ctx) => ctx.callTool('probe', {}));
await host.close();
