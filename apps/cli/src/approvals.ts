import { parseArgs } from 'node:util';
import { decideApproval, pendingApprovals } from '@perennis/sdk';
import { Storage } from '@perennis/storage';

export function approvalsCommand(command: 'approvals' | 'approve' | 'reject', args: string[]) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true,
    options: { db: { type: 'string', default: '.perennis/agent.sqlite' }, note: { type: 'string' }, reason: { type: 'string' } } });
  const storage = new Storage(values.db!, { readOnly: command === 'approvals' });
  try {
    if (command === 'approvals' && !positionals.length) return pendingApprovals(storage);
    if (positionals.length !== 1 || command === 'approvals') throw new Error('Expected a single callId');
    const [callId] = positionals;
    return { callId, eventId: decideApproval(storage, callId, command === 'approve' ? 'approved' : 'rejected',
      command === 'approve' ? values.note : values.reason) };
  } finally { storage.close(); }
}
