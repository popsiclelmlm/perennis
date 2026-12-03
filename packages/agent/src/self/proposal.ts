import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { revisionPattern } from './git.ts';

export function relativeProposalPath(path: string): boolean {
  return !isAbsolute(path) && !/[\\:\x00]/.test(path) &&
    path.split('/').every((part) => part !== '' && !part.startsWith('.') && part !== 'secrets' && part !== 'node_modules');
}

const id = z.uuid();
const version = z.string().regex(revisionPattern);
const nonempty = z.string().trim().min(1).max(2000);
export const proposalInput = z.strictObject({ title: z.string().trim().min(1).max(140).regex(/^[^\r\n]+$/),
  motivation: id, expectedEffect: nonempty, rollbackPlan: nonempty });
export const proposalSchema = proposalInput.extend({
  proposalId: id, baseVersion: version, proposalVersion: version, patchSha256: z.string().regex(/^[a-f0-9]{64}$/),
  paths: z.array(z.string().refine(relativeProposalPath)).min(1).max(100), learningId: z.string().optional(),
});
export type Proposal = z.infer<typeof proposalSchema>;
export const maxPatchBytes = 2 * 1024 * 1024;

export function patchDigest(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

export function proposalPatch(data: string, proposal: Proposal): string {
  const file = join(data, 'proposals', `${id.parse(proposal.proposalId)}.patch`);
  if (!lstatSync(join(data, 'proposals'), { throwIfNoEntry: false })?.isDirectory()) throw new Error('Invalid proposal directory');
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.nlink !== 1 || stat.size > maxPatchBytes) throw new Error('Invalid proposal artifact');
  const patch = readFileSync(file, 'utf8');
  if (patchDigest(patch) !== proposal.patchSha256) throw new Error('Proposal digest mismatch');
  return patch;
}
