import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, matchesGlob } from 'node:path';
import { z } from 'zod';
import { checkSource, codeVersion, commit, events, git, localAuthor, proposalPatch, proposalSchema, recordAgentEvent, runLocal } from '@perennis/agent';
import type { Proposal } from '@perennis/agent';
import { newId } from '@perennis/protocol';
import { approvalDecision, requestApproval } from '@perennis/sdk';
import type { Storage } from '@perennis/storage';

export const evolved = 'refs/heads/evolved';
const dayMs = 86_400_000;
const hashFile = 'scripts/a-line-report.sha256';
const regression = 'apps/agent/tests/scenarios/replay.ts';
const replaySchema = z.strictObject({ completed: z.int().nonnegative(), successes: z.int().nonnegative(), denied: z.int().nonnegative() });

export function currentVersion(root: string) {
  try { return git(root, ['rev-parse', '--verify', evolved]).trim(); } catch { return codeVersion(root); }
}

export function cleanCheckout(root: string, base: string) {
  const directory = mkdtempSync(join(tmpdir(), 'perennis-gate-'));
  const path = join(directory, 'checkout');
  try { git(root, ['worktree', 'add', '--detach', path, base]); }
  catch (error) { rmSync(directory, { recursive: true, force: true }); throw error; }
  return {
    path, directory,
    close() {
      try { git(root, ['worktree', 'remove', '--force', path]); }
      finally { rmSync(directory, { recursive: true, force: true }); }
    },
  };
}

export type Merge = { proposalId: string; motivation: string; from: string; to: string; paths: string[]; gates: string[]; patchSha256: string; learningId?: string };
type GateResult = { status: 'merged'; merge: Merge } | { status: 'pending'; callId: string } | { status: 'rejected'; reason: string };
type GateOptions = { root: string; data: string; storage: Storage; maxDaily?: number; approvalTimeoutMs?: number; now?: () => number };

async function verifyALine(checkout: string, repository: string, base: string): Promise<boolean> {
  const check = join(checkout, 'scripts', '.governor-a-line.ts');
  try {
    const expected = git(repository, ['show', `${base}:${hashFile}`]).trim();
    if (!/^[a-f0-9]{64}$/.test(expected)) return false;
    const baseScript = git(repository, ['show', `${base}:scripts/a-line-report-hash.ts`]);
    writeFileSync(check, baseScript, { flag: 'wx', mode: 0o600 });
    const result = await runLocal(checkout, process.execPath, ['--disable-warning=ExperimentalWarning', check, '--expect', expected]);
    return result.ok && result.stdout.trim() === expected;
  } catch { return false; }
  finally { rmSync(check, { force: true }); }
}

async function regressions(candidate: string, root: string, base: string): Promise<boolean> {
  const original = cleanCheckout(root, base);
  try {
    const install = await runLocal(original.path, 'pnpm', ['install', '--offline', '--frozen-lockfile', '--ignore-scripts']);
    if (!install.ok) return false;
    const run = (path: string) => runLocal(path, process.execPath, ['--disable-warning=ExperimentalWarning', regression]);
    const [reference, trial] = await Promise.all([run(original.path), run(candidate)]);
    if (!reference.ok || !trial.ok) return false;
    const before = replaySchema.parse(JSON.parse(reference.stdout));
    const after = replaySchema.parse(JSON.parse(trial.stdout));
    return after.completed >= before.completed && after.successes >= before.successes && after.denied <= before.denied;
  } catch { return false; }
  finally { original.close(); }
}

export class Governor {
  private readonly options: GateOptions;

  constructor(options: GateOptions) {
    this.options = options;
  }

  async process(proposal: Proposal): Promise<GateResult> {
    const { root, data, storage, maxDaily = 3, approvalTimeoutMs = dayMs, now = Date.now } = this.options;
    const record = (type: `app.${string}`, payload: Parameters<typeof recordAgentEvent>[2]) =>
      recordAgentEvent(storage, type, payload, undefined, { source: 'governor', now: now() });
    const read = (type: string) => events(storage, type).map(({ payload }) => payload)
      .filter((payload) => (payload as { proposalId?: string }).proposalId === proposal.proposalId);
    const merged = read('app.self.merged').at(-1) as Merge | undefined;
    if (merged) return { status: 'merged', merge: merged };
    const rejected = read('app.self.rejected').at(-1) as { reason: string } | undefined;
    if (rejected) return { status: 'rejected', reason: rejected.reason };
    const reject = (reason: string): GateResult => {
      record('app.self.rejected', { proposalId: proposal.proposalId, motivation: proposal.motivation, reason,
        ...(proposal.learningId ? { learningId: proposal.learningId } : {}) });
      return { status: 'rejected', reason };
    };
    const base = currentVersion(root);
    const priorMerge = read('app.self.merge_started').at(-1) as Merge | undefined;
    if (priorMerge?.to === base) {
      record('app.self.merged', priorMerge);
      return { status: 'merged', merge: priorMerge };
    }
    const motivation = storage.readEvent(proposal.motivation);
    if (!motivation || !['app.episode.reflected', 'app.capability.requested'].includes(motivation.type)) return reject('invalid_motivation');

    const candidate = cleanCheckout(root, base);
    try {
      const patch = join(candidate.directory, 'proposal.patch');
      try {
        writeFileSync(patch, proposalPatch(data, proposal), { mode: 0o600 });
        git(candidate.path, ['apply', '--index', '--3way', patch]);
      } catch { return reject('apply_conflict'); }
      const paths = git(candidate.path, ['diff', '--cached', '--name-only', '-z']).split('\0').filter(Boolean).sort();
      if (!paths.length || JSON.stringify(paths) !== JSON.stringify([...proposal.paths].sort())) return reject('patch_paths_changed');
      const staged = git(candidate.path, ['write-tree']).trim();

      const checks = await checkSource(candidate.path);
      const sameHash = checks.phase === 'check' && await verifyALine(candidate.path, root, base);
      if (checks.phase === 'install') return reject('dependency_install_failed');
      if (!sameHash || paths.includes(hashFile)) return reject('a_line_changed');
      if (!checks.ok) return reject('checks_failed');

      const protectedPaths = z.array(z.string().min(1)).parse(JSON.parse(git(root, ['show', `${base}:config/agent/protected-paths.json`])));
      const protectedChanges = paths.filter((path) => protectedPaths.some((pattern) => matchesGlob(path, pattern)));
      if (protectedChanges.length) {
        const review = (read('app.self.awaiting_approval') as { callId: string; expiresAt: number; base: string }[])
          .findLast((item) => item.base === base);
        if (!review) {
          const callId = newId();
          const stamp = now();
          const expiresAt = stamp + approvalTimeoutMs;
          storage.transaction(() => {
            requestApproval(storage, { callId, tool: 'governor.merge', args: { proposalId: proposal.proposalId,
              paths: protectedChanges, patchSha256: proposal.patchSha256, base }, risk: 'high',
              rationale: 'The patch changes operator-protected paths', expiresAt }, { now: stamp });
            record('app.self.awaiting_approval', { proposalId: proposal.proposalId, callId, base, expiresAt });
          });
          return { status: 'pending', callId };
        }
        const decision = approvalDecision(storage, review.callId);
        if (decision === 'rejected') return reject('operator_rejected');
        if (!decision && now() >= review.expiresAt) return reject('operator_approval_expired');
        if (!decision) return { status: 'pending', callId: review.callId };
      }

      if (!await regressions(candidate.path, root, base)) return reject('regression_failed');
      const day = Math.floor(now() / dayMs);
      if (events(storage, 'app.self.merged').filter(({ at }) => Math.floor(at / dayMs) === day).length >= maxDaily) return reject('daily_limit');
      try {
        if (git(candidate.path, ['write-tree']).trim() !== staged) return reject('checks_changed_patch');
        git(candidate.path, ['diff', '--quiet']);
      } catch { return reject('checks_changed_patch'); }

      const to = commit(candidate.path, proposal.title, localAuthor(root));
      const merge: Merge = { proposalId: proposal.proposalId, motivation: proposal.motivation, from: base, to, paths, patchSha256: proposal.patchSha256, gates: [
        'clean_apply', 'pnpm_check', 'a_line_hash', protectedChanges.length ? 'operator_approval' : 'unprotected_paths',
        'cassette_regression', 'daily_limit',
      ], ...(proposal.learningId ? { learningId: proposal.learningId } : {}) };
      if (currentVersion(root) !== base) return reject('base_changed');
      let expected: string;
      try { expected = git(root, ['rev-parse', '--verify', evolved]).trim(); } catch { expected = '0'.repeat(base.length); }
      if (expected !== base && !/^0+$/.test(expected)) return reject('base_changed');
      record('app.self.merge_started', merge);
      git(root, ['update-ref', evolved, to, expected]);
      record('app.self.merged', merge);
      return { status: 'merged', merge };
    } finally { candidate.close(); }
  }

  async next() {
    const { storage } = this.options;
    const finished = new Set(events(storage, 'app.self.merged', 'app.self.rejected')
      .map(({ payload }) => (payload as { proposalId: string }).proposalId));
    const proposal = events(storage, 'app.self.proposed').map(({ payload }) => proposalSchema.parse(payload))
      .find(({ proposalId }) => !finished.has(proposalId));
    return proposal ? this.process(proposal) : { status: 'idle' as const };
  }
}
