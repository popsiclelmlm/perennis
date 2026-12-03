import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { policyToolRuleSchema } from '@perennis/protocol';
import { z } from 'zod';
import type { ToolRegistry } from './registry.ts';

const namePattern = /^learned\.[a-z][a-z0-9_.-]{0,55}$/;
const learnedRules = z.record(z.string().regex(namePattern), policyToolRuleSchema);

export function learnedPolicy(root: string) {
  const path = join(root, 'config/agent/learned.policy.json');
  return lstatSync(path, { throwIfNoEntry: false })?.isFile() ? learnedRules.parse(JSON.parse(readFileSync(path, 'utf8'))) : {};
}

export async function registerLearned(registry: ToolRegistry, root: string) {
  const directory = join(root, 'apps/agent/src/tools/learned');
  if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return;
  const add: ToolRegistry['add'] = (tool) => {
    if (!namePattern.test(tool.name)) throw new Error('Learned tool name must start with learned.');
    registry.add(tool);
  };
  for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile() || !/^[a-z][a-z0-9_-]*\.ts$/.test(entry.name)) continue;
    const module = await import(pathToFileURL(join(directory, entry.name)).href) as { register?: (target: Pick<ToolRegistry, 'add'>) => void };
    if (typeof module.register !== 'function') throw new Error('Learned tool must export register');
    module.register({ add });
  }
}
