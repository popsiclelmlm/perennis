import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { checkSource, commit, events, git, learningId, localAuthor, maxPatchBytes, patchDigest, proposalInput, proposalSchema, recordAgentEvent, revisionPattern } from '@perennis/agent';
import type { Proposal } from '@perennis/agent';
import type { Storage } from '@perennis/storage';
import { newId } from '@perennis/protocol';
import { z } from 'zod';
import { toolError } from './errors.ts';
import { relativeFile, ScopedFiles } from './files.ts';
import { defineTool, parameters, zodParameters } from './registry.ts';
import type { ToolRegistry } from './registry.ts';

const id = z.uuid();
const version = z.string().regex(revisionPattern);
function directory(path: string): string {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (!lstatSync(path).isDirectory()) throw new Error('Self directory must be a real directory');
  return realpathSync(path);
}

export class SelfWorkspace {
  readonly path: string;
  readonly data: string;
  private readonly source: string;
  private readonly base: string;
  private readonly gitDir: string;
  private readonly storage: Storage;
  private proposalId: string;

  constructor(source: string, data: string, base: string, storage: Storage) {
    this.source = realpathSync(source);
    this.base = version.parse(base);
    this.storage = storage;
    this.data = directory(data);
    this.path = join(this.data, 'worktree');
    this.gitDir = join(this.data, 'staging.git');
    if (!existsSync(this.gitDir)) git(this.data, ['init', '--bare', 'staging.git']);
    if (!lstatSync(this.gitDir).isDirectory() || git(this.gitDir, ['rev-parse', '--is-bare-repository']).trim() !== 'true') {
      throw new Error('Invalid isolated Git directory');
    }
    git(this.gitDir, ['-c', 'protocol.file.allow=always', 'fetch', '--no-tags', '--no-write-fetch-head', this.source, this.base]);
    const state = join(this.data, 'worktree-state.json');
    const saved = existsSync(state) && lstatSync(state).isFile() ? JSON.parse(readFileSync(state, 'utf8')) as { base: string; id: string } : undefined;
    if (existsSync(this.path)) {
      this.verifyBoundary();
      if (saved?.base === base && id.safeParse(saved.id).success) {
        this.proposalId = saved.id;
        this.verifyBranch();
        return;
      }
      git(this.gitDir, ['worktree', 'remove', '--force', this.path]);
    }
    this.proposalId = newId();
    git(this.gitDir, ['worktree', 'add', '-b', `agent/${this.proposalId}`, this.path, this.base]);
    writeFileSync(state, JSON.stringify({ id: this.proposalId, base }), { mode: 0o600 });
    this.verifyBoundary();
  }

  private verifyBoundary() {
    if (!lstatSync(this.path).isDirectory()) throw new Error('Invalid self worktree path');
    const common = git(this.path, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim();
    if (realpathSync(common) !== this.gitDir || git(this.path, ['rev-parse', '--show-toplevel']).trim() !== this.path) {
      throw new Error('Self worktree is outside the staging repository');
    }
  }

  private verifyBranch() {
    this.verifyBoundary();
    if (git(this.path, ['symbolic-ref', '--short', 'HEAD']).trim() !== `agent/${this.proposalId}`) throw new Error('Invalid self worktree branch');
  }

  private beginEdit() {
    this.verifyBranch();
    if (git(this.path, ['rev-parse', 'HEAD']).trim() !== this.base) {
      this.proposalId = newId();
      git(this.path, ['switch', '-c', `agent/${this.proposalId}`, this.base]);
      writeFileSync(join(this.data, 'worktree-state.json'), JSON.stringify({ id: this.proposalId, base: this.base }), { mode: 0o600 });
    }
  }

  status() {
    this.verifyBranch();
    return { path: 'self/worktree', codeVersion: git(this.path, ['rev-parse', 'HEAD']).trim(), branch: `agent/${this.proposalId}` };
  }

  edit(input: EditInput) {
    const edits = editList(input);
    this.beginEdit();
    const files = new ScopedFiles(this.path);
    if (!edits) files.write(input.file, input.text ?? '');
    else files.write(input.file, applyEdits(files.read(input.file), edits));
    return edits?.length ?? 0;
  }

  async check(signal?: AbortSignal) {
    this.verifyBranch();
    return checkSource(this.path, signal);
  }

  propose(input: unknown, runId?: string) {
    this.verifyBranch();
    const proposal = proposalInput.parse(input);
    const motivation = this.storage.readEvent(proposal.motivation);
    if (!motivation || !['app.episode.reflected', 'app.capability.requested'].includes(motivation.type)) {
      throw new Error('Motivation must reference a reflection or capability request');
    }
    if (events(this.storage, 'app.self.proposed').some(({ payload }) => (payload as Proposal).proposalId === this.proposalId)) {
      throw new Error('Proposal already submitted');
    }
    const author = localAuthor(this.source);
    git(this.path, ['add', '-A', '--', '.']);
    const paths = git(this.path, ['diff', '--cached', '--name-only', '-z', this.base]).split('\0').filter(Boolean);
    if (!paths.length || paths.length > 100 || paths.some((path) => !relativeFile(path))) throw new Error('Invalid proposal paths');
    const patch = git(this.path, ['diff', '--cached', '--binary', '--full-index', this.base]);
    if (!patch || Buffer.byteLength(patch) > maxPatchBytes) throw new Error('Invalid proposal size');
    const proposalVersion = git(this.path, ['rev-parse', 'HEAD']).trim() === this.base ? commit(this.path, proposal.title, author)
      : git(this.path, ['rev-parse', 'HEAD']).trim();
    const patches = directory(resolve(this.data, 'proposals'));
    const artifact = join(patches, `${this.proposalId}.patch`);
    if (existsSync(artifact)) {
      if (readFileSync(artifact, 'utf8') !== patch) throw new Error('Proposal artifact already exists with different content');
    } else writeFileSync(artifact, patch, { flag: 'wx', mode: 0o600 });
    const payload = motivation.payload as { need?: string; reflection?: { capabilityGaps?: { need: string }[] } };
    const gaps = payload.reflection?.capabilityGaps;
    const need = payload.need ?? (gaps?.length === 1 ? gaps[0].need : undefined);
    const result = proposalSchema.parse({ ...proposal, proposalId: this.proposalId, baseVersion: this.base, proposalVersion,
      patchSha256: patchDigest(patch), paths, ...(need ? { learningId: learningId(need) } : {}) });
    recordAgentEvent(this.storage, 'app.self.proposed', result, runId);
    return result;
  }
}

export function registerEvolution(registry: ToolRegistry, worktree: SelfWorkspace) {
  registry.add(defineTool('self.workspace', {
    description: 'Inspect the relative source worktree, current commit and proposal branch.',
    parameters: parameters({}), risk: 'read', idempotent: true, async execute() { return { value: worktree.status() }; },
  }));
  registry.add(defineTool('self.edit', {
    description: 'Edit a text file in the proposal worktree. Either pass text to write the whole file, '
      + 'or pass edits: [{ oldText, newText }, ...] to replace several fragments in one call. '
      + 'Each oldText must match the current file exactly once, edits must not overlap, and they apply all or nothing. '
      + '(Legacy form: text with replace replaces one fragment.)',
    parameters: parameters({
      file: { type: 'string' },
      text: { type: 'string', maxLength: 65_536 },
      replace: { type: 'string', minLength: 1 },
      edits: { type: 'array', minItems: 1, maxItems: maxEdits, items: { type: 'object',
        properties: { oldText: { type: 'string', minLength: 1 }, newText: { type: 'string', maxLength: 65_536 } },
        required: ['oldText', 'newText'], additionalProperties: false } },
    }, ['file']),
    risk: 'medium', idempotent: false,
    async execute(args: EditInput) { return { value: { file: args.file, replaced: worktree.edit(args) } }; },
  }));
  registry.add(defineTool('self.check', {
    description: 'Run the offline checks in the proposal worktree.',
    parameters: parameters({}), risk: 'low', timeoutMs: 310_000, idempotent: false,
    async execute(_args, { signal }) { return { value: await worktree.check(signal) }; },
  }));
  registry.add(defineTool('self.propose', {
    description: 'Commit and submit the worktree patch referencing a real motivation event.',
    parameters: zodParameters(proposalInput),
    risk: 'medium', idempotent: false,
    async execute(args, { runId }) { return { value: worktree.propose(args, runId) }; },
  }));
}

export const maxEdits = 20;
type Edit = { oldText: string; newText: string };
export type EditInput = { file: string; text?: string; replace?: string; edits?: Edit[] };

/** 把三种调用形式归一：整文件写返回 undefined，单处替换（旧形式）和多处替换都返回替换列表 */
function editList({ text, replace, edits }: EditInput): Edit[] | undefined {
  if (edits !== undefined) {
    if (text !== undefined || replace !== undefined) throw toolError('invalid_arguments.edits', 'Use edits alone, without text or replace');
    return edits;
  }
  if (text === undefined) throw toolError('invalid_arguments.text', 'Pass text or edits');
  return replace === undefined ? undefined : [{ oldText: replace, newText: text }];
}

/**
 * 多处精确替换：每段 oldText 都在原文里定位且只能出现一次，各段不能重叠，全部成功才写回。
 * 错误码带上第几段（从 1 开始），模型只看得到错误码，靠它知道该改哪一段
 */
export function applyEdits(source: string, edits: Edit[]): string {
  const located = edits.map((edit, index) => {
    const at = source.indexOf(edit.oldText);
    if (at < 0) throw toolError(`edit_not_found.${index + 1}`, `Edit ${index + 1}: oldText was not found`);
    if (source.indexOf(edit.oldText, at + 1) >= 0) throw toolError(`edit_ambiguous.${index + 1}`, `Edit ${index + 1}: oldText matches more than once`);
    return { ...edit, at, end: at + edit.oldText.length, index };
  }).sort((a, b) => a.at - b.at);
  let result = '';
  let cursor = 0;
  for (const edit of located) {
    if (edit.at < cursor) throw toolError(`edit_overlap.${edit.index + 1}`, `Edit ${edit.index + 1} overlaps another edit`);
    result += source.slice(cursor, edit.at) + edit.newText;
    cursor = edit.end;
  }
  return result + source.slice(cursor);
}
