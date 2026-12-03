import { VirtualClock } from '../../packages/kernel/src/index.ts';
import { episodeFixture } from '../agent/support.ts';

const [database, startAt] = process.argv.slice(2);
const fixture = episodeFixture(database, { clock: new VirtualClock(Number(startAt)), crash: true });
await fixture.host.start();
await fixture.episode();
await fixture.close();
