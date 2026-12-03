import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join, posix } from 'node:path';
import ts from 'typescript';
import { governanceEventTypes } from '@perennis/protocol';
import { z } from 'zod';

export type SourceLocation = { file: string; line: number };
interface ModuleInfo {
  file: string;
  sha256: string;
  exports: string[];
  tools: Record<string, SourceLocation>;
  events: Record<string, SourceLocation[]>;
  imports: string[];
}
const safePart = (part: string) => !['', '.', '..', 'secrets', 'node_modules'].includes(part) && !part.startsWith('.');
const isSource = (file: string) => /^(?:packages\/[^/]+\/src\/|apps\/(?:agent|governor)\/src\/|tests\/).+\.ts$/.test(file) ||
  /^config\/agent\/[^/]+\.json$/.test(file);

export const codeReferenceSchema = z.strictObject({ file: z.string(), line: z.int().positive(), quote: z.string().min(1).max(4096) });
export const selfNoteSchema = z.strictObject({
  module: z.string(),
  explanations: z.array(z.strictObject({
    text: z.string().trim().min(1).max(2000), references: z.array(codeReferenceSchema).min(1).max(12),
  })).min(1).max(20),
});
export type SelfNote = z.infer<typeof selfNoteSchema>;

function visitModules(root: string, directory: string): string[] {
  const target = join(root, directory);
  if (!lstatSync(target, { throwIfNoEntry: false })?.isDirectory()) return [];
  const files: string[] = [];
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    if (!safePart(entry.name)) continue;
    const file = posix.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...visitModules(root, file));
    else if (entry.isFile() && isSource(file)) files.push(file);
  }
  return files;
}

function describe(file: string, content: string, sha256: string): ModuleInfo {
  const exports = new Set<string>();
  const tools: Record<string, SourceLocation> = Object.create(null);
  const events: Record<string, SourceLocation[]> = Object.create(null);
  const imports: string[] = [];
  if (file.endsWith('.ts')) {
    const syntax = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true);
    const governanceAliases = new Set<string>();
    for (const node of syntax.statements) {
      if (!ts.isImportDeclaration(node)) continue;
      const bindings = node.importClause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const entry of bindings.elements) {
          if ((entry.propertyName ?? entry.name).text === 'governanceEventTypes') governanceAliases.add(entry.name.text);
        }
      }
    }
    const eventNames = (node: ts.Node): string[] => {
      if (ts.isStringLiteral(node)) return [node.text];
      if (ts.isConditionalExpression(node)) return [...eventNames(node.whenTrue), ...eventNames(node.whenFalse)];
      if (ts.isPropertyAccessExpression(node) && governanceAliases.has(node.expression.getText(syntax))) {
        const candidate = governanceEventTypes[node.name.text as keyof typeof governanceEventTypes];
        return candidate ? [candidate] : [];
      }
      return [];
    };
    const location = (node: ts.Node) => ({ file, line: syntax.getLineAndCharacterOfPosition(node.getStart(syntax)).line + 1 });
    const visit = (node: ts.Node) => {
      if (ts.isPropertyAssignment(node) && node.name.getText(syntax) === 'name' && ts.isStringLiteral(node.initializer) &&
          ts.isObjectLiteralExpression(node.parent) &&
          node.parent.properties.some((property) => property.name?.getText(syntax) === 'parameters')) {
        tools[node.initializer.text] = location(node);
      }
      if (ts.isCallExpression(node) && node.expression.getText(syntax) === 'defineTool' && node.arguments[0] &&
          ts.isStringLiteral(node.arguments[0])) tools[node.arguments[0].text] = location(node.arguments[0]);
      if (ts.isCallExpression(node) && /(?:\.record|\bnewEvent|\brecordAgentEvent|\bthis\.append)$/.test(node.expression.getText(syntax))) {
        const argument = node.arguments[node.expression.getText(syntax) === 'recordAgentEvent' ? 1 : 0];
        if (argument) for (const name of eventNames(argument)) (events[name] ??= []).push(location(argument));
      }
      ts.forEachChild(node, visit);
    };
    for (const node of syntax.statements) {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text.startsWith('.')) {
        imports.push(posix.normalize(posix.join(posix.dirname(file), node.moduleSpecifier.text)));
      }
      if (ts.isExportDeclaration(node)) {
        if (node.exportClause && ts.isNamedExports(node.exportClause)) {
          for (const symbol of node.exportClause.elements) exports.add(symbol.name.text);
        } else exports.add(node.exportClause?.name.text ?? `* from ${node.moduleSpecifier?.getText(syntax)}`);
      }
      if (ts.isExportAssignment(node)) exports.add('default');
      if (ts.canHaveModifiers(node) && ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) {
        if ('name' in node && node.name && ts.isIdentifier(node.name as ts.Node)) exports.add((node.name as ts.Identifier).text);
        if (ts.isVariableStatement(node)) for (const variable of node.declarationList.declarations) exports.add(variable.name.getText(syntax));
        if (ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword)) exports.add('default');
      }
    }
    visit(syntax);
  }
  return { file, sha256, exports: [...exports].sort(), tools, events, imports };
}

export class CodeMap {
  private readonly root: string;
  private readonly cache = new Map<string, ModuleInfo>();

  constructor(root: string) {
    this.root = realpathSync(root);
  }

  private path(file: string): string {
    if (isAbsolute(file) || file.includes('\\') || !file.split('/').every(safePart) || !isSource(file)) throw new Error('Source path is not allowed');
    let target = this.root;
    for (const part of file.split('/')) {
      target = join(target, part);
      if (lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('Source links are not allowed');
    }
    if (!lstatSync(target, { throwIfNoEntry: false })?.isFile()) throw new Error('Source file does not exist');
    return target;
  }

  read(file: string): string {
    return readFileSync(this.path(file), 'utf8');
  }

  private files(): string[] {
    const packages = join(this.root, 'packages');
    const packageDirs = lstatSync(packages, { throwIfNoEntry: false })?.isDirectory()
      ? readdirSync(packages, { withFileTypes: true }).filter((entry) => entry.isDirectory() && safePart(entry.name))
      : [];
    const roots = [...packageDirs.map((entry) => `packages/${entry.name}/src`), 'apps/agent/src', 'apps/governor/src', 'tests', 'config/agent'];
    return roots.flatMap((root) => {
      let directory = this.root;
      for (const part of root.split('/')) {
        directory = join(directory, part);
        if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return [];
      }
      return visitModules(this.root, root);
    }).sort();
  }

  module(file: string): ModuleInfo {
    const content = this.read(file);
    const hash = createHash('sha256').update(content).digest('hex');
    const cached = this.cache.get(file);
    if (cached?.sha256 === hash) return cached;
    const entry = describe(file, content, hash);
    this.cache.set(file, entry);
    return entry;
  }

  snapshot() {
    const modules = this.files().map((file) => this.module(file));
    const tests = modules.filter(({ file }) => file.startsWith('tests/'));
    return {
      modules: modules.filter(({ file }) => !file.startsWith('tests/')).map(({ imports: _imports, ...module }) => ({
        ...module, tests: tests.filter(({ imports }) => imports.includes(module.file)).map(({ file }) => file),
      })),
      tools: Object.assign(Object.create(null) as Record<string, SourceLocation>,
        ...modules.filter(({ file }) => !file.startsWith('tests/')).map(({ tools }) => tools)),
    };
  }

  search(query: string) {
    if (!query.trim() || query.length > 200) throw new Error('Expected a source query of 1–200 characters');
    const matches: { file: string; line: number; text: string }[] = [];
    for (const file of this.files()) {
      for (const [index, text] of this.read(file).split('\n').entries()) {
        if (!text.includes(query)) continue;
        matches.push({ file, line: index + 1, text: text.slice(0, 400) });
        if (matches.length === 50) return matches;
      }
    }
    return matches;
  }

  validateNote(input: unknown): SelfNote {
    const note = selfNoteSchema.parse(input);
    this.path(note.module);
    for (const { references } of note.explanations) {
      if (!references.some(({ file }) => file === note.module)) throw new Error('Each explanation must reference its module');
      for (const { file, line, quote } of references) {
        const lines = quote.split('\n');
        if (this.read(file).split('\n').slice(line - 1, line - 1 + lines.length).join('\n') !== quote) {
          throw new Error('Source citation no longer matches');
        }
      }
    }
    return note;
  }
}
