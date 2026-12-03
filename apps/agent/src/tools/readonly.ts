import type { JsonValue } from '@perennis/protocol';
import { activeGoal, goalProgress } from '@perennis/agent';
import type { CodeMap } from '@perennis/agent';
import type { Storage } from '@perennis/storage';
import { toolError } from './errors.ts';
import { defineTool, parameters } from './registry.ts';
import type { ToolRegistry } from './registry.ts';
import type { ScopedFiles } from './files.ts';

type Citation = { file: string; line: number; quote: string } | { sha256: string; quote: string };
type Claim = { text: string; citations: Citation[] };

export function registerReadOnly(registry: ToolRegistry, storage: Storage, files: ScopedFiles, code: CodeMap, snapshots: ScopedFiles) {
  registry.add(defineTool('ledger.read', {
    description: 'Read the active operator goal and confirmed ledger progress.',
    parameters: parameters({}), risk: 'read', idempotent: true,
    async execute() {
      const goal = activeGoal(storage);
      return { value: { goal, progress: goal && goalProgress(storage, goal) } };
    },
  }));
  registry.add(defineTool('notes.read', {
    description: 'Read a note under workspace/notes. Pass an empty path to list the existing notes.',
    parameters: parameters({ path: { type: 'string' } }), risk: 'low', idempotent: true,
    async execute({ path }: { path: string }): Promise<{ value: JsonValue }> {
      const trimmed = path.trim().replace(/^\.\/?$/, '');
      if (!trimmed) return { value: { notes: files.list('notes') } };
      return { value: { text: files.read(`notes/${trimmed}`) } };
    },
  }));
  registry.add(defineTool('notes.write', {
    description: 'Write a note under workspace/notes. Plain planning notes need only path and text. A research note also passes claims: '
      + '[{ "text": "<claim>", "citations": [{ "sha256": "<sha256 returned by web.fetch>", "quote": "<exact text copied from that page>" }] }]. '
      + 'Every claim needs at least one citation and the quote must appear verbatim in the fetched page.',
    parameters: parameters({ path: { type: 'string' }, text: { type: 'string', maxLength: 65_536 },
      claims: { type: 'array', maxItems: 30, items: { type: 'object' } } }, ['path', 'text']),
    risk: 'low', idempotent: false,
    async execute({ path, text, claims }: { path: string; text: string; claims?: Claim[] }) {
      for (const { text: claim, citations } of claims ?? []) {
        if (typeof claim !== 'string' || !claim.trim() || !Array.isArray(citations) || !citations.length) throw toolError('claim_needs_citation', 'Research claims need citations');
        for (const citation of citations) {
          if (!citation || typeof citation.quote !== 'string' || !citation.quote) throw toolError('citation_needs_quote', 'Citation needs an exact quote');
          if ('sha256' in citation) {
            const snapshot = /^[0-9a-f]{64}$/.test(citation.sha256) ? (() => {
              try { return snapshots.read(`${citation.sha256}.txt`); } catch { return undefined; }
            })() : undefined;
            if (snapshot === undefined) throw toolError('citation_unknown_page', 'Cite the sha256 of a page fetched with web.fetch');
            if (!snapshot.includes(citation.quote)) throw toolError('citation_quote_mismatch', 'The quote does not appear in the fetched page');
          } else {
            try {
              code.validateNote({ module: citation.file, explanations: [{ text: claim, references: [citation] }] });
            } catch {
              throw toolError('code_citation_invalid', 'The source citation does not match the current code');
            }
          }
        }
      }
      files.write(`notes/${path}`, claims ? JSON.stringify({ text, claims }, null, 2) : text);
      return { value: { path, citedClaims: claims?.length ?? 0 } };
    },
  }));
}
