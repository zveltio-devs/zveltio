/**
 * An audit row is written after the act it records committed, so it has no
 * transaction to fail with: when its write fails, nobody would know it was
 * owed. It goes to the job queue instead and is written from there.
 */

import { getDb } from '../db/index.js';
import { type AuditEvent, putAuditRow, setLateAuditWriter } from './audit.js';
import { type JobQueue, jobQueue, onJobQueueStart, QUEUE_RETENTION } from './data/index.js';
import { runOutsideTenantContext } from './tenancy/index.js';

export const AUDIT_RETRY_QUEUE = 'audit.retry';

/** Ten tries over most of a day. The job's id is the row's, so a repeated one adds nothing. */
const RETRY = { retryLimit: 10, retryDelay: 60, retryBackoff: true } as const;

async function queueAuditRow(event: AuditEvent, id: string): Promise<void> {
  const boss = jobQueue();
  if (!boss) throw new Error('the job queue is not running');
  await boss.createQueue(AUDIT_RETRY_QUEUE, QUEUE_RETENTION);
  await boss.send(AUDIT_RETRY_QUEUE, event, { ...RETRY, id });
}

/** Queue the rows that fail, and write the queued ones, on this instance. */
export function startAuditRetryWorker(): void {
  setLateAuditWriter(queueAuditRow);
  onJobQueueStart(async (boss: JobQueue) => {
    await boss.createQueue(AUDIT_RETRY_QUEUE, QUEUE_RETENTION);
    await boss.work<AuditEvent, void, { includeMetadata: true }>(
      AUDIT_RETRY_QUEUE,
      { includeMetadata: true },
      async ([j]) => {
        const { id, data, retryCount, retryLimit } = j!;
        try {
          await runOutsideTenantContext(() => putAuditRow(getDb(), data, { id, again: true }));
        } catch (err) {
          if (retryCount >= retryLimit) {
            console.error(
              `[Audit] Gave up on an audit event (${(err as Error)?.message ?? err}):`,
              JSON.stringify({ id, ...data }),
            );
          }
          throw err;
        }
      },
    );
  });
}
