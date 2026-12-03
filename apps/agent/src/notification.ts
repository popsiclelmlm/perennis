import { publicUrl } from './tools/web.ts';

export function approvalNotifier(reference: string | undefined, transport: typeof fetch, env = process.env) {
  if (!reference || !env[reference]) return undefined;
  const url = publicUrl(env[reference]);
  return async (notice: { pending: number; callId: string }) => {
    const response = await transport(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(notice) });
    await response.body?.cancel();
  };
}
