import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { commit, git } from '../../packages/agent/src/index.ts';

export const author = { name: 'Fixture Agent', email: ['fixture', 'noreply.invalid'].join(String.fromCharCode(64)) };
export const modulePath = 'apps/agent/src/fixture.ts';

export function write(root: string, path: string, content: string) {
  const target = join(root, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}

export function gitFixture(parent: string) {
  const root = join(parent, 'repo');
  mkdirSync(root);
  git(root, ['init', '-b', 'master']);
  git(root, ['config', '--local', 'user.name', author.name]);
  git(root, ['config', '--local', 'user.email', author.email]);
  write(root, '.gitignore', 'node_modules/\n');
  write(root, 'package.json', JSON.stringify({ name: 'fixture', private: true, type: 'module',
    scripts: { check: 'node check.ts' } }));
  write(root, 'pnpm-lock.yaml', "lockfileVersion: '9.0'\nimporters:\n  .: {}\n");
  write(root, modulePath, 'export const fixture = 1;\n');
  write(root, 'check.ts', "import assert from 'node:assert/strict';\nimport { fixture } from './apps/agent/src/fixture.ts';\nassert.ok(fixture > 0);\n");
  write(root, 'config/agent/protected-paths.json', JSON.stringify(['apps/governor/**', 'config/agent/*.policy.json']));
  write(root, 'config/agent/learned.policy.json', '{}');
  write(root, 'scripts/a-line-report.sha256', `${'a'.repeat(64)}\n`);
  write(root, 'scripts/a-line-report-hash.ts', [
    "import { fixture } from '../apps/agent/src/fixture.ts';",
    "const value = (fixture === 9 ? 'b' : 'a').repeat(64);",
    "console.log(value);",
    "if (process.argv.at(-1) !== value) process.exitCode = 1;",
  ].join('\n'));
  write(root, 'apps/agent/tests/scenarios/replay.ts', "console.log(JSON.stringify({completed:1,successes:1,denied:0}));\n");
  git(root, ['add', '-A']);
  const version = commit(root, 'Initialize offline fixture', author);
  return { root, version };
}
