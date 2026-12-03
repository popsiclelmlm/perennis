import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import test from 'node:test';
import { calibration, events, rankStrategies, strategies } from '../packages/agent/src/index.ts';
import { episodeFixture } from './agent/support.ts';
import { tempDir } from './sdk/support.ts';

test('S1 验收 5：连续五轮零进度且需调整，策略只暂停一次并从推荐移除', async (t) => {
  const database = join(tempDir(t), 'strategy.sqlite');
  const fixture = episodeFixture(database);
  t.after(() => fixture.close());
  fixture.setGoal();
  await fixture.host.start();
  for (let round = 1; round <= 6; round++) {
    const result = await fixture.episode();
    assert.equal(result.status === 'completed' && result.value.status, 'reflected');
    assert.equal(events(fixture.storage, 'app.strategy.paused').length, round < 5 ? 0 : 1);
  }
  const [strategy] = strategies(fixture.storage);
  assert.equal(strategy.status, 'paused');
  assert.equal(strategy.episodes, 6);
  assert.equal(strategy.progressUsd, '0');
  assert.ok(strategy.spentTokens > 0);
  assert.equal(rankStrategies([strategy, { ...strategy, id: 'new', status: 'active', episodes: 0 }])[0].id, 'new');
  const status = JSON.parse(execFileSync(process.execPath,
    ['--disable-warning=ExperimentalWarning', 'apps/agent/src/main.ts', '--db', database, 'status'], { encoding: 'utf8' }));
  assert.equal(status.strategies[0].status, 'paused');
  assert.equal(status.calibration.samples, 6);
});

test('S1 验收 6：滚动 Brier 分数、空样本和置信度 1 的末档', () => {
  const input = [{ confidence: 0, succeeded: false }, { confidence: 0.25, succeeded: true },
    { confidence: 0.5, succeeded: false }, { confidence: 1, succeeded: true }];
  const result = calibration(input, 3);
  assert.equal(result.samples, 3);
  assert.equal(result.brier, (0.75 ** 2 + 0.5 ** 2) / 3);
  assert.equal(result.bins.length, 10);
  assert.deepEqual(result.bins[2], { lower: 0.2, upper: 0.3, samples: 1, meanConfidence: 0.25, successRate: 1 });
  assert.deepEqual(result.bins[9], { lower: 0.9, upper: 1, samples: 1, meanConfidence: 1, successRate: 1 });
  assert.equal(calibration([]).brier, null);
});
