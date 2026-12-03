import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { recordAgentEvent } from '../packages/agent/src/index.ts';
import { newEvent, newId } from '../packages/protocol/src/index.ts';
import { verifyAuditText } from '../apps/cli/src/audit.ts';
import { episodeFixture } from './agent/support.ts';
import { writeConfig } from './console/agent.ts';
import { fixture } from './console/fixture.ts';

const runCli = (app: string, ...args: string[]) => execFileSync(process.execPath,
  ['--disable-warning=ExperimentalWarning', `apps/${app}/src/main.ts`, ...args], { encoding: 'utf8' });

test('C5 进化提案、门禁、健康和回滚对账，按版本统计与 CLI 相等', async (t) => {
  const f = fixture(t);
  const config = writeConfig(f.base);
  const sample = episodeFixture(config.database);
  f.cleanup.push(() => sample.close());
  sample.setGoal();
  await sample.host.start();
  await sample.episode();
  const { storage } = sample;
  const motivation = storage.queryEvents({ type: 'app.episode.reflected' }).events[0].id;
  const from = 'a'.repeat(40);
  const to = 'b'.repeat(40);
  const patchSha256 = 'c'.repeat(64);
  function proposal(title: string) {
    const proposalId = newId();
    recordAgentEvent(storage, 'app.self.proposed', {
      title, proposalId, motivation, baseVersion: from, proposalVersion: to, patchSha256,
      paths: ['packages/agent/src/status.ts'], expectedEffect: '验证效果', rollbackPlan: '恢复版本',
    });
    return proposalId;
  }
  const approved = proposal('合入后回滚');
  const waiting = proposal('待审批');
  const rejected = proposal('报告变化');
  const callId = newId();
  recordAgentEvent(storage, 'app.self.awaiting_approval', { proposalId: waiting, callId, base: from });
  recordAgentEvent(storage, 'app.self.rejected', { proposalId: rejected, reason: 'a_line_changed' });
  recordAgentEvent(storage, 'app.self.merged', { proposalId: approved, from, to, patchSha256,
    gates: ['clean_apply', 'pnpm_check', 'a_line_hash', 'unprotected_paths'] });
  recordAgentEvent(storage, 'app.self.rolled_back', { proposalId: approved, from, to, reason: 'health_check_failed' });
  recordAgentEvent(storage, 'app.self.rollback_result', { proposalId: approved, codeVersion: from, healthy: true });

  const api = await f.start();
  await api.json(api.post('/api/instances', { id: 'agent', name: '进化夹具', kind: 'agent', stage: 's3', database: 'agent.sqlite' }), 201);
  const view = await api.json(api.get('/api/i/agent/evolution'));
  assert.deepEqual(view.proposals.map((item: { status: string }) => item.status), ['rejected', 'awaiting', 'merged']);
  assert.ok(view.proposals[0].gates.some((item: { name: string; status: string }) => item.name === 'a_line_hash' && item.status === 'failed'));
  assert.equal(view.proposals[1].approval, callId);
  assert.ok(view.proposals[1].gates.some((item: { status: string }) => item.status === 'awaiting'));
  assert.ok(view.proposals[2].gates.some((item: { status: string }) => item.status === 'not_required'));
  assert.deepEqual(view.versions.map(({ health, rolledBack, rollbackHealthy, proposalId }: {
    health: boolean; rolledBack: boolean; rollbackHealthy: boolean; proposalId: string;
  }) => [health, rolledBack, rollbackHealthy, proposalId]), [[false, true, true, approved]]);
  assert.deepEqual(view.comparison, JSON.parse(runCli('agent', 'evolution', '--db', config.database, '--config', join(f.base, 'agent.json'))));
  assert.equal(view.comparison[0].episodes, 1);
});

test('C5 CLI 对照表覆盖两个帮助输出的每个命令，README 记录本机启动与 SSH', () => {
  const groups = new Set(['policy', 'audit', 'balance', 'lab', 'goal', 'account']);
  function commands(app: string, prefix: string) {
    return runCli(app, '--help').split('\n').filter((line) => /^ {2}[a-z]/.test(line)).flatMap((line) =>
      line.trim().split(/ \| (?=[a-z])/).map((variant) => {
        const [command, argument] = variant.split(/\s+/);
        return `${prefix} ${command}${groups.has(command) || command === 'timeline' && argument === '--html' ? ` ${argument}` : ''}`;
      }));
  }
  const report = readFileSync('docs/reports/console-acceptance.md', 'utf8');
  const rows = [...report.matchAll(/^\| `(perennis(?:-agent)? [^`]+)` \| (已覆盖|第二期|不做) \| (.+) \|$/gm)];
  const actual = rows.map((row) => row[1]);
  const expected = [...commands('cli', 'perennis'), ...commands('agent', 'perennis-agent')];
  assert.deepEqual(actual.sort(), expected.sort());
  assert.equal(actual.length, new Set(actual).size);
  const readme = readFileSync('README.md', 'utf8');
  for (const command of ['pnpm perennis console', 'http://127.0.0.1:4317/#token=', 'ssh -N -L 4317:127.0.0.1:4317', '.perennis/console.json']) {
    assert.ok(readme.includes(command), command);
  }
  assert.match(readme, /docs\/reports\/console-acceptance\.md/);
});

test('C5 实例事件和导出不披露本地凭据、令牌或认证串，审计链仍可验证', async (t) => {
  const f = fixture(t);
  const storage = f.database('runtime', 'safe-fixture');
  mkdirSync(join(f.base, 'secrets'));
  writeFileSync(join(f.base, 'secrets/fixture-ref'), 'fixture-credential-content');
  storage.append(newEvent('app.fixture.credentials', 'fixture', f.clock.now(), {
    reference: 'fixture-ref', text: 'fixture-credential-content fixture-console Bearer artificial-authorization',
    url: 'https://fixture.invalid/?x_api_key=artificial-query-value',
    line: 'FIXTURE_API_KEY=artificial-env-assignment',
  }));
  const api = await f.start();
  const base = '/api/i/main';
  const audit = await api.post(`${base}/export/audit`);
  const text = await audit.text();
  assert.equal(verifyAuditText(text, { head: audit.headers.get('x-audit-head') ?? undefined }).ok, true);
  const timeline = await api.post(`${base}/export/timeline`);
  const events = await api.json(api.get(`${base}/events?type=app.fixture`));
  for (const raw of [text, await timeline.text(), JSON.stringify(events)]) {
    assert.match(raw, /fixture-ref/);
    assert.doesNotMatch(raw, /fixture-credential-content|fixture-console|artificial-authorization|artificial-query-value|artificial-env-assignment/);
  }
});
