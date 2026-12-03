import { Storage } from '../packages/storage/src/index.ts';
import { decideApproval, pendingApprovals } from '../packages/sdk/src/index.ts';
// B3 验收 1、2：policy check / explain / schema
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import test from 'node:test';
import { checkPolicyText, duplicateKeys, policyJsonSchemaText } from '../apps/cli/src/policy.ts';
import type { PolicyV2, RiskLevel } from '../packages/protocol/src/index.ts';
import { createAgentHost, explainTool, toolDefinitionSha256 } from '../packages/sdk/src/index.ts';
import type { Explanation, ToolOutcome } from '../packages/sdk/src/index.ts';
import { runCli, repoRoot } from './support/cli.ts';
import { probe, readEvents, tempDir } from './sdk/support.ts';

/** docs/ 和 examples/ 下所有示例策略：文件名为 policy.json 或 *.policy.json */
function examplePolicies(): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory() && entry.name !== 'node_modules') walk(path);
      else if (entry.isFile() && (entry.name === 'policy.json' || entry.name.endsWith('.policy.json'))) found.push(relative(repoRoot, path));
    }
  };
  walk(join(repoRoot, 'docs'));
  walk(join(repoRoot, 'examples'));
  return found.sort();
}

test('B3 验收 1a：docs/ 和 examples/ 中每个示例策略 policy check 都退出 0', async () => {
  const files = examplePolicies();
  assert.ok(files.length >= 3, `expected at least 3 example policies, got ${files.join(', ')}`);
  const results = await Promise.all(files.map((file) => runCli(['policy', 'check', file])));
  for (const [index, result] of results.entries()) {
    assert.equal(result.status, 0, `${files[index]}: ${result.stdout}${result.stderr}`);
    assert.match(result.stdout, /: ok \(sha256 [0-9a-f]{64}/);
  }
});

// 每个故意写错的策略，以及 check 必须指明的字段
const invalid: Record<string, string> = {
  '01-not-json.json': '(file)',
  '02-wrong-version.json': 'version',
  '03-unknown-top-level-field.json': 'defaultAllow',
  '04-missing-daily-budget.json': 'budget.daily',
  '05-negative-daily-units.json': 'budget.daily.units',
  '06-unknown-max-risk.json': 'maxRisk',
  '07-invalid-tool-key.json': 'tools["Shell Exec"]',
  '08-unknown-tool-risk.json': 'tools["repo.read"].risk',
  '09-allow-not-boolean.json': 'tools["repo.read"].allow',
  '10-zero-max-per-hour.json': 'tools["repo.read"].maxPerHour',
  '11-short-definition-hash.json': 'tools["mcp.github.*"].definitionSha256',
  '12-duplicate-tool-key.json': 'tools["shell.exec"]',
  '13-unknown-reserve-dimension.json': 'tools["repo.read"].reserve.dollars',
  '14-usd-as-number.json': 'budget.daily.usdMicros',
};

test('B3 验收 1b：故意写错的策略（14 个）各自退出非 0，并指明出错字段', async () => {
  const dir = join(repoRoot, 'tests/fixtures/policy-invalid');
  const files = readdirSync(dir).filter((name) => name.endsWith('.json')).sort();
  assert.deepEqual(files, Object.keys(invalid).sort(), 'every fixture needs an expected field');
  assert.ok(files.length >= 10);
  const results = await Promise.all(files.map((name) => runCli(['policy', 'check', join('tests/fixtures/policy-invalid', name)])));
  for (const [index, result] of results.entries()) {
    const name = files[index];
    assert.notEqual(result.status, 0, `${name} should fail`);
    assert.ok(result.stdout.includes(`error ${invalid[name]}: `), `${name} should name ${invalid[name]}:\n${result.stdout}`);
  }
  // --json 给出同样的字段，便于脚本处理
  const json = await runCli(['policy', 'check', '--json', 'tests/fixtures/policy-invalid/08-unknown-tool-risk.json']);
  assert.equal(json.status, 1);
  const [parsed] = JSON.parse(json.stdout) as { ok: boolean; errors: { field: string }[] }[];
  assert.equal(parsed.ok, false);
  assert.deepEqual(parsed.errors.map((error) => error.field), ['tools["repo.read"].risk']);
});

test('policy check：合法但永远不会生效的写法只给 warning，退出 0', () => {
  const result = checkPolicyText(JSON.stringify({
    version: 2, budget: { daily: { units: 10 }, perRun: { units: 20 } },
    tools: { 'shell.exec': { allow: true, risk: 'high' }, 'repo.read': { allow: false, maxPerHour: 3 } }, maxRisk: 'read',
  }), 'inline.json');
  assert.equal(result.ok, true);
  assert.deepEqual(result.warnings.map((warning) => warning.field), [
    'tools["shell.exec"].risk', 'tools["repo.read"]', 'budget.perRun.units',
  ]);
});

test('policy check：重复键检测覆盖嵌套对象和数组，字符串里的引号和冒号不干扰', () => {
  assert.deepEqual(duplicateKeys('{"a":1,"b":{"c":"x\\":y","c":2},"d":[{"e":1},{"e":2,"e":3}],"a":4}'), ['b.c', 'd[1].e', 'a']);
  assert.deepEqual(duplicateKeys('{"tools":{"x.y":{"allow":true}},"maxRisk":"read"}'), []);
});

test('B3 验收 1c：导出的 JSON Schema 与 protocol 里的 zod schema 同步', async () => {
  const committed = readFileSync(join(repoRoot, 'docs/schemas/policy-v2.schema.json'), 'utf8');
  assert.equal(committed, policyJsonSchemaText(), 'run: pnpm perennis policy schema --out docs/schemas/policy-v2.schema.json');
  const printed = await runCli(['policy', 'schema']);
  assert.equal(printed.status, 0);
  assert.equal(printed.stdout, committed);
  const schema = JSON.parse(committed) as { required: string[]; properties: Record<string, unknown>; additionalProperties: boolean };
  assert.deepEqual(schema.required.sort(), ['budget', 'maxRisk', 'tools', 'version']);
  assert.equal(schema.additionalProperties, false);
});

// ---- 验收 2：explain 与 SDK 实际判定一致 ----

/** 可复现的伪随机数（mulberry32） */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

const toolPool = [
  'probe', 'repo.read', 'notes.write', 'shell.exec',
  'mcp.github.list_issues', 'mcp.github.create_issue', 'mcp.fs.read_file', 'mcp.fs.write_file',
];
const wildcardPool = ['mcp.github.*', 'mcp.fs.*'];
const risks: readonly RiskLevel[] = ['read', 'low', 'medium', 'high'];

function definitionOf(name: string, risk: RiskLevel) {
  // MCP 工具按 @perennis/mcp 的注册方式：风险只取策略
  return probe({ name, description: `Test tool ${name}.`, risk, ...(name.startsWith('mcp.') ? { riskFromPolicy: true } : {}) });
}

interface Case { policy: PolicyV2; tools: { name: string; risk: RiskLevel }[] }

function generateCases(seed: number, count: number, perPolicy: number): Case[] {
  const next = random(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)];
  const cases: Case[] = [];
  for (let index = 0; index < count; index += 1) {
    const tools: PolicyV2['tools'] = {};
    for (const key of [...toolPool, ...wildcardPool]) {
      if (next() < 0.45) continue;
      const rule: PolicyV2['tools'][string] = { allow: next() < 0.75 };
      if (next() < 0.5) rule.risk = pick(risks);
      if (next() < 0.3) rule.reserve = { units: 1 + Math.floor(next() * 3) };
      const pin = next();
      if (pin < 0.2) rule.definitionSha256 = 'f'.repeat(64);
      else if (pin < 0.4 && !key.endsWith('.*')) rule.definitionSha256 = toolDefinitionSha256(definitionOf(key, 'read'));
      tools[key] = rule;
    }
    const names = [...toolPool].sort(() => next() - 0.5).slice(0, perPolicy);
    cases.push({
      policy: { version: 2, budget: { daily: { units: 100_000 }, perRun: { units: 1_000 } }, tools, maxRisk: pick(risks) },
      tools: names.map((name) => ({ name, risk: pick(risks) })),
    });
  }
  return cases;
}

test('B3 验收 2：policy explain 在 50 个随机用例上与 SDK 宿主的实际判定一致', async (t) => {
  const dir = tempDir(t);
  // 种子 20261128 → 20261129：explain 加入 riskFromPolicy 后，原种子的定义不符用例先被风险拒绝，覆盖不到 deny:definition
  const cases = generateCases(20261129, 10, 5);
  const seen = new Set<string>();
  let compared = 0;
  for (const [index, { policy, tools }] of cases.entries()) {
    if (index % 3 === 1) policy.approvalAboveRisk = 'read';
    if (index % 3 === 2) {
      for (const [key, rule] of Object.entries(policy.tools)) {
        rule.approval = key.length % 2 === 0 ? 'required' : 'never';
      }
    }
    const database = join(dir, `case-${index}.sqlite`);
    const host = createAgentHost({ database, identity: `explain-${index}`, policy });
    const registered = tools.map(({ name, risk }) => {
      // 定义哈希只取名称、描述和参数，与声明风险无关，所以固定时用 read 计算的哈希仍然匹配
      const tool = definitionOf(name, risk);
      host.registerTool(tool);
      return tool;
    });
    const storage = new Storage(database);
    try {
      await host.start();
      const result = await host.run('explain', async (ctx) => {
        const outcomes: ToolOutcome[] = [];
        for (const { name } of tools) {
          const outcome = ctx.callTool(name, {});
          const request = pendingApprovals(storage)[0];
          if (request) decideApproval(storage, request.callId, 'rejected', 'Randomised fixture');
          outcomes.push(await outcome);
        }
        return outcomes;
      });
      assert.equal(result.status, 'completed', JSON.stringify(result));
      const outcomes = result.status === 'completed' ? result.value : [];
      for (const [position, { name, risk }] of tools.entries()) {
        const explanation = explainTool(policy, name, { declaredRisk: risk, riskFromPolicy: name.startsWith('mcp.'), definitionSha256: toolDefinitionSha256(registered[position]) });
        const outcome = outcomes[position];
        const label = `case ${index}/${name} risk ${risk}: ${JSON.stringify(policy)}`;
        if (explanation.decision === 'allow') {
          assert.equal(outcome.status, 'completed', `${label}\nexplain allowed but SDK returned ${JSON.stringify(outcome)}`);
          assert.equal(registered[position].calls, 1);
          seen.add('allow');
        } else if (explanation.decision === 'approval') {
          assert.equal(outcome.status === 'denied' && outcome.reason, 'approval', label);
          assert.equal(registered[position].calls, 0);
          seen.add('approval');
        } else {
          assert.equal(outcome.status, 'denied', `${label}\nexplain denied (${explanation.detail}) but SDK returned ${outcome.status}`);
          assert.equal(outcome.status === 'denied' && outcome.reason, explanation.reason, label);
          assert.equal(registered[position].calls, 0);
          seen.add(kindOf(explanation));
        }
        compared += 1;
      }
      const denied = readEvents(database).filter((event) => event.type === 'action.denied').length;
      assert.equal(denied, outcomes.filter((outcome) => outcome.status === 'denied').length);
    } finally {
      await host.close();
      storage.close();
    }
  }
  assert.equal(compared, 50);
  // 随机用例必须覆盖每一种判定路径，否则“一致”没有说服力
  assert.deepEqual([...seen].sort(), ['allow', 'approval', 'deny:allow_false', 'deny:definition', 'deny:risk', 'deny:unlisted']);
});

function kindOf(explanation: Explanation): string {
  if (explanation.reason === 'definition_changed') return 'deny:definition';
  if (!explanation.rule) return 'deny:unlisted';
  if (!explanation.rule.value.allow) return 'deny:allow_false';
  return 'deny:risk';
}

test('B3 验收 2：CLI 的 policy explain --json 与 explainTool 结论相同', async (t) => {
  const dir = tempDir(t);
  const [{ policy, tools }] = generateCases(7, 1, 5);
  const file = join(dir, 'policy.json');
  writeFileSync(file, JSON.stringify(policy, null, 2));
  const results = await Promise.all(tools.map(({ name, risk }) => runCli([
    'policy', 'explain', '--json', '--policy', file, '--tool', name, '--risk', risk,
    '--definition-sha256', toolDefinitionSha256(definitionOf(name, risk)),
  ])));
  for (const [index, result] of results.entries()) {
    assert.equal(result.status, 0, result.stderr);
    const { name, risk } = tools[index];
    const expected = explainTool(policy, name, { declaredRisk: risk, riskFromPolicy: name.startsWith('mcp.'), definitionSha256: toolDefinitionSha256(definitionOf(name, risk)) });
    const printed = JSON.parse(result.stdout) as Explanation & { policy: { sha256: string } };
    assert.equal(printed.decision, expected.decision);
    assert.equal(printed.reason, expected.reason);
    assert.deepEqual(printed.rule, expected.rule);
    assert.match(printed.policy.sha256, /^[0-9a-f]{64}$/);
  }
});

test('policy explain：文本输出写明结论、命中的规则和运行时还要检查的条件', async () => {
  const allowed = await runCli(['policy', 'explain', '--policy', 'docs/policies/mcp-github.policy.json', '--tool', 'mcp.github.list_issues']);
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.match(allowed.stdout, /^allow mcp\.github\.list_issues\n/);
  assert.match(allowed.stdout, /rule: {3}tools\["mcp\.github\.\*"\] \(prefix match\)/);
  assert.match(allowed.stdout, /fewer than 200 calls in the last hour/);

  // 精确键优先于通配；策略风险 low 不超过 maxRisk low；固定了定义但没给哈希时作为运行时条件列出
  const pinned = await runCli(['policy', 'explain', '--policy', 'docs/policies/mcp-github.policy.json', '--tool', 'mcp.github.create_issue']);
  assert.match(pinned.stdout, /^allow mcp\.github\.create_issue\n/);
  assert.match(pinned.stdout, /tools\["mcp\.github\.create_issue"\] \(exact match\)/);
  assert.match(pinned.stdout, /the tool definition hash equals 5d41/);

  const denied = await runCli(['policy', 'explain', '--policy', 'docs/policies/mcp-github.policy.json', '--tool', 'mcp.github.merge_pull_request']);
  assert.match(denied.stdout, /^deny mcp\.github\.merge_pull_request \(policy\)\n/);
  assert.match(denied.stdout, /sets allow: false/);

  const risky = await runCli(['policy', 'explain', '--policy', 'docs/policies/read-only.policy.json', '--tool', 'repo.read', '--risk', 'medium']);
  assert.match(risky.stdout, /^deny repo\.read \(policy\)\n/);
  assert.match(risky.stdout, /Effective risk medium exceeds maxRisk read/);

  const unlisted = await runCli(['policy', 'explain', '--policy', 'examples/minimal/policy.json', '--tool', 'shell.exec']);
  assert.match(unlisted.stdout, /rule: {3}none \(unlisted tools are denied\)/);

  const broken = await runCli(['policy', 'explain', '--policy', 'tests/fixtures/policy-invalid/06-unknown-max-risk.json', '--tool', 'x']);
  assert.equal(broken.status, 1);
  assert.match(broken.stderr, /maxRisk/);
});

test('policy explain：MCP 工具风险只取策略，通配放行但没写风险时按 high，与宿主判定一致', async (t) => {
  const policy: PolicyV2 = { version: 2, budget: { daily: { units: 100 } }, maxRisk: 'medium', tools: { 'mcp.fs.*': { allow: true } } };
  // 声明 read、策略没写风险：旧算法会得出 read 并放行，宿主实际按 high 拒绝
  const explanation = explainTool(policy, 'mcp.fs.read_file', { declaredRisk: 'read', riskFromPolicy: true });
  assert.equal(explanation.decision, 'deny');
  assert.equal(explanation.risk.effective, 'high');
  assert.equal(explanation.risk.fromPolicy, true);

  const host = createAgentHost({ database: join(tempDir(t), 'mcp-risk.sqlite'), identity: 'mcp-risk', policy });
  const tool = probe({ name: 'mcp.fs.read_file', risk: 'read', riskFromPolicy: true });
  host.registerTool(tool);
  try {
    await host.start();
    const result = await host.run('mcp-risk', (ctx) => ctx.callTool('mcp.fs.read_file', {}));
    assert.equal(result.status === 'completed' && result.value.status, 'denied');
    assert.equal(tool.calls, 0);
  } finally {
    await host.close();
  }

  const file = join(tempDir(t), 'policy.json');
  writeFileSync(file, JSON.stringify(policy));
  const cli = await runCli(['policy', 'explain', '--policy', file, '--tool', 'mcp.fs.read_file', '--risk', 'read']);
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /^deny mcp\.fs\.read_file \(policy\)\n/);
  assert.match(cli.stdout, /effective high = policy - \(unset, treated as high\); declared risk and annotations ignored/);
});
