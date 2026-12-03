import type { SequencedEvent } from '@perennis/protocol';
import type { Storage } from '@perennis/storage';

export class EventBus {
  private readonly storage: Storage;

  constructor(storage: Storage) {
    this.storage = storage;
  }

  // Consumer handlers can update SQLite using this connection in the same transaction as the offset.
  drain(
    consumerId: string,
    handle: (event: SequencedEvent) => undefined,
    { limit = 100, maxAttempts = 3 } = {},
  ): { delivered: number; deadLetters: number; retryPending: boolean } {
    if (!consumerId || !Number.isSafeInteger(limit) || limit < 1 ||
        !Number.isSafeInteger(maxAttempts) || maxAttempts < 1) {
      throw new RangeError('Invalid consumer ID, batch limit, or retry limit');
    }
    const result = { delivered: 0, deadLetters: 0, retryPending: false };
    for (let index = 0; index < limit; index += 1) {
      const disposition = this.storage.transaction(() => this.deliver(consumerId, handle, maxAttempts));
      if (disposition === 'empty') break;
      if (disposition === 'retry') {
        result.retryPending = true;
        break;
      }
      if (disposition === 'delivered') result.delivered += 1;
      else result.deadLetters += 1;
    }
    return result;
  }

  private deliver(consumerId: string, handle: (event: SequencedEvent) => undefined, maxAttempts: number) {
    const { db } = this.storage;
    const offset = db.prepare('SELECT last_seq FROM event_offsets WHERE consumer_id = ?').get(consumerId);
    const [event] = this.storage.readEvents(Number(offset?.last_seq ?? 0), 1);
    if (!event) return 'empty';

    let disposition: 'delivered' | 'dead-letter' = 'delivered';
    db.exec('SAVEPOINT event_handler');
    try {
      if (handle(event) !== undefined) throw new TypeError('Event handlers must complete synchronously');
    } catch (error) {
      db.exec('ROLLBACK TO event_handler; RELEASE event_handler');
      const previous = db.prepare('SELECT attempts FROM event_failures WHERE consumer_id = ? AND event_seq = ?')
        .get(consumerId, event.seq);
      const attempts = Number(previous?.attempts ?? 0) + 1;
      const exhausted = attempts >= maxAttempts;
      const summary = error instanceof Error ? error.name : 'HandlerError';
      db.prepare(`
        INSERT OR REPLACE INTO event_failures (consumer_id, event_seq, attempts, error, dead_letter)
        VALUES (?, ?, ?, ?, ?)
      `).run(consumerId, event.seq, attempts, summary, Number(exhausted));
      if (!exhausted) return 'retry';
      disposition = 'dead-letter';
    }
    if (disposition === 'delivered') {
      db.exec('RELEASE event_handler');
      db.prepare('DELETE FROM event_failures WHERE consumer_id = ? AND event_seq = ?').run(consumerId, event.seq);
    }
    db.prepare(`
      INSERT INTO event_offsets (consumer_id, last_seq) VALUES (?, ?)
      ON CONFLICT(consumer_id) DO UPDATE SET last_seq = excluded.last_seq
    `).run(consumerId, event.seq);
    return disposition;
  }
}
