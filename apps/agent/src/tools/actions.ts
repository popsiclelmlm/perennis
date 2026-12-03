import { credentialPattern } from './credentials.ts';
import type { Credentials } from './credentials.ts';
import { maxTextBytes } from './files.ts';
import type { ScopedFiles } from './files.ts';
import { defineTool, parameters } from './registry.ts';
import type { ToolRegistry } from './registry.ts';
import { shellTimeoutMs } from './sandbox.ts';
import type { Sandbox } from './sandbox.ts';
import { bodyText, publicUrl } from './web.ts';
import type { fetchPage } from './web.ts';

type Request = { url: string; method: 'POST' | 'PUT' | 'PATCH' | 'DELETE'; body?: string; credentialRef?: string };

export function registerActions(registry: ToolRegistry, options: {
  workspace: ScopedFiles;
  executor: Sandbox;
  credentials: Credentials;
  credentialOrigins: Record<string, string>;
  transport: typeof fetch;
  page: ReturnType<typeof fetchPage>;
}) {
  const { workspace, executor, credentials, credentialOrigins, transport, page } = options;
  registry.add(defineTool('shell.exec', {
    description: 'Run a shell command with the workspace as the fixed current directory.',
    parameters: parameters({ command: { type: 'string', minLength: 1, maxLength: 4096 }, cwd: { type: 'string', const: '.' } }, ['command']),
    risk: 'high', idempotent: false, timeoutMs: shellTimeoutMs,
    async execute({ command }: { command: string }, { signal }) { return { value: await executor.execute(command, signal) }; },
  }));
  registry.add(defineTool('fs.read', {
    description: 'Read a relative workspace file as text.',
    parameters: parameters({ path: { type: 'string' } }), risk: 'low', idempotent: true,
    async execute({ path }: { path: string }) { return { value: { text: workspace.read(path) } }; },
  }));
  registry.add(defineTool('fs.write', {
    description: 'Write a relative workspace file as text.',
    parameters: parameters({ path: { type: 'string' }, text: { type: 'string', maxLength: maxTextBytes } }),
    risk: 'medium', idempotent: false,
    async execute({ path, text }: { path: string; text: string }) { workspace.write(path, text); return { value: { path } }; },
  }));
  registry.add(defineTool('http.get', {
    description: 'Fetch an HTTP page as plain text.',
    parameters: parameters({ url: { type: 'string', maxLength: 2048 } }), risk: 'read', idempotent: true,
    async execute(args: { url: string }, { signal }) { return page(args, signal); },
  }));
  registry.add(defineTool('http.request', {
    description: 'Make a non-GET request, optionally using a credential reference bound to the destination.',
    parameters: parameters({ url: { type: 'string', maxLength: 2048 }, method: { enum: ['POST', 'PUT', 'PATCH', 'DELETE'] },
      body: { type: 'string', maxLength: maxTextBytes }, credentialRef: { type: 'string', pattern: credentialPattern } }, ['url', 'method']),
    risk: 'high', idempotent: false,
    validateArguments({ url, credentialRef }: Request) {
      try {
        const address = publicUrl(url);
        const bound = credentialRef ? Object.hasOwn(credentialOrigins, credentialRef) && credentialOrigins[credentialRef] : null;
        if (credentialRef && (address.protocol !== 'https:' || bound !== address.origin)) return 'Credential reference is not bound to this origin';
      } catch { return 'Use an HTTP URL without embedded credentials'; }
    },
    async execute({ url, method, body, credentialRef }: Request, { signal }) {
      const headers: Record<string, string> = {};
      if (body !== undefined) headers['content-type'] = 'application/json';
      if (credentialRef) headers.Authorization = `Bearer ${credentials.resolve(credentialRef)}`;
      const address = publicUrl(url);
      const response = await transport(address, { headers, body, method, signal, redirect: 'error' });
      const { text, sha256, truncated } = await bodyText(response, maxTextBytes);
      const auditResult = { status: response.status, sha256, truncated };
      return { value: { ...auditResult, text }, auditResult };
    },
  }));
}
