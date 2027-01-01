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

/** Ten tries over most of a day. The row's id is the job's, so a repeated one adds nothing. */
const RETRY = { retryLimit: 10, retryDelay: 60, retryBackoff: true } as const;

async function queueAuditRow(event: AuditEvent): Promise<void> {
  const boss = jobQueue();
  if (!boss) throw new Error('the job queue is not running');
  await boss.createQueue(AUDIT_RETRY_QUEUE, QUEUE_RETENTION);
  await boss.send(AUDIT_RETRY_QUEUE, event, RETRY);
}

/** Queue the rows that fail, and write the queued ones, on this instance. */
export function startAuditRetryWorker(): void {
  setLateAuditWriter(queueAuditRow);
  onJobQueueStart(async (boss: JobQueue) => {
    await boss.createQueue(AUDIT_RETRY_QUEUE, QUEUE_RETENTION);
    await boss.work<AuditEvent>(AUDIT_RETRY_QUEUE, async ([j]) => {
      await runOutsideTenantContext(() => putAuditRow(getDb(), j!.data, j!.id));
    });
  });
}
