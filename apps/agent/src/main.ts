#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { activeGoal, agentStatus, closeGoal, episodeStory, evolutionStats, confirmIncome, goalProgress, recordOperatorMessage, setGoal } from '@perennis/agent';
import { decideApproval, pendingApprovals } from '@perennis/sdk';
import { Storage } from '@perennis/storage';
import { readConfig } from './config.ts';
import { Credentials } from './tools/credentials.ts';
import { fulfillAccount } from './tools/requests.ts';
import { launchAgent, runSelfCheck } from './runner.ts';

const help = `Usage: pnpm perennis-agent <command> [--config <file>] [--db <file>]

  start [--stage s1|s2|s3] [--once] [--detach] [--restart-stopped] [--self <dir>]
  status
  story [--last N]
  say <text>
  goal set --file <json>
  goal show
  goal close --reason achieved|abandoned|replaced
  confirm-income <claimId>
  approvals
  approve <callId> [--note <text>]
  reject <callId> --reason <text>
  account fulfill <requestId> --credential <reference>
  evolution
  self-check
`;

function openLog(path: string): number {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND |
    constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  const stat = fstatSync(fd);
  if (stat.isFile() && stat.nlink === 1) return fd;
  closeSync(fd);
  throw new Error('Detached logs must be regular files');
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      db: { type: 'string' }, credential: { type: 'string' }, note: { type: 'string' }, file: { type: 'string' }, reason: { type: 'string' }, config: { type: 'string' }, self: { type: 'string' },
      last: { type: 'string' }, stage: { type: 'string', default: 's1' }, once: { type: 'boolean' }, detach: { type: 'boolean' },
      'restart-stopped': { type: 'boolean' },
    },
  });
  const [command, argument, id] = positionals;
  const config = readConfig(values.config);
  const database = values.db ?? config.database;
  if (command === 'self-check') return runSelfCheck({ ...config, database });
  if (command === 'start') {
    if (values.stage !== 's1' && values.stage !== 's2' && values.stage !== 's3') throw new Error('Invalid agent stage');
    if (values.detach) {
      mkdirSync(dirname(database), { recursive: true, mode: 0o700 });
      const out = openLog(`${database}.out.log`);
      let err: number | undefined;
      try {
        err = openLog(`${database}.err.log`);
        const processArgs = process.argv.slice(1).filter((value) => value !== '--detach');
        const child = spawn(process.execPath, [...process.execArgv, ...processArgs], { detached: true, stdio: ['ignore', out, err] });
        child.unref();
        return { detached: true, pid: child.pid };
      } finally { closeSync(out); if (err !== undefined) closeSync(err); }
    }
    return launchAgent({ ...config, database, selfDirectory: values.self ?? config.selfDirectory }, values.stage, !!values.once, !!values['restart-stopped']);
  }
  if (!['goal', 'confirm-income', 'status', 'approvals', 'approve', 'reject', 'account', 'evolution', 'story', 'say'].includes(command)) throw new Error('Usage: perennis-agent start, goal set|show|close, status, or confirm-income <claimId>');
  const storage = new Storage(database, { create: true });
  try {
    if (command === 'account' && argument === 'fulfill' && id && values.credential) {
      return { eventId: fulfillAccount(storage, id, values.credential, new Credentials('secrets')) };
    }
    if (command === 'approvals') return pendingApprovals(storage);
    if ((command === 'approve' || command === 'reject') && argument) {
      return { eventId: decideApproval(storage, argument, command === 'approve' ? 'approved' : 'rejected',
        command === 'approve' ? values.note : values.reason) };
    }
    if (command === 'evolution') return evolutionStats(storage);
    if (command === 'status') return agentStatus(storage, config);
    if (command === 'say') {
      if (id !== undefined) throw new Error('Use one quoted argument for the message');
      return recordOperatorMessage(storage, argument);
    }
    if (command === 'story') {
      if (values.last !== undefined && !/^\d+$/.test(values.last)) throw new Error('--last must be an integer');
      const rows = episodeStory(storage, Number(values.last ?? 10));
      return rows.map(({ headline }) => `${headline}\n`).join('');
    }
    if (command === 'confirm-income' && argument) return { snapshotId: confirmIncome(storage, argument) };
    if (command === 'goal' && argument === 'set' && values.file) {
      return setGoal(storage, JSON.parse(readFileSync(values.file, 'utf8')));
    }
    if (command === 'goal' && argument === 'close') {
      closeGoal(storage, values.reason);
      return { closed: true };
    }
    if (command === 'goal' && argument === 'show') {
      const goal = activeGoal(storage);
      return { goal, progress: goal && goalProgress(storage, goal) };
    }
    throw new Error('Invalid goal command');
  } finally {
    storage.close();
  }
}

try {
  if (!process.argv[2] || ['--help', '-h'].includes(process.argv[2])) process.stdout.write(help);
  else {
    const output = await main();
    if (typeof output === 'string') process.stdout.write(output);
    else console.log(JSON.stringify(output, null, 2));
  }
} catch (error) {
  console.error(error instanceof Error ? error.message.replaceAll(process.cwd(), '.') : 'Command failed');
  process.exitCode = 1;
}
