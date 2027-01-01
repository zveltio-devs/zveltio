/**
 * An audit row written beside the act it records, after the request settled, has
 * no transaction to fail with: when its write fails, nobody would know it was
 * owed. It goes to the job queue instead and is written from there.
 */

import { type Database, getDb } from '../db/index.js';
import { type AuditEvent, putAuditRow, trackAuditWrite } from './audit.js';
import { type JobQueue, jobQueue, onJobQueueStart, QUEUE_RETENTION } from './data/index.js';
import { runOutsideTenantContext } from './tenancy/index.js';

export const AUDIT_RETRY_QUEUE = 'audit.retry';

type TenantAuditEvent = AuditEvent & { tenantId: string };

/** Ten tries over most of a day. The row's id is the job's, so a repeated one adds nothing. */
const RETRY = { retryLimit: 10, retryDelay: 60, retryBackoff: true } as const;

/** `auditLog`, and when the row cannot be written now, a job that writes it later. */
export function auditLogRetried(db: Database, event: TenantAuditEvent): Promise<void> {
  return trackAuditWrite(writeOrQueue(db, event));
}

async function writeOrQueue(db: Database, event: TenantAuditEvent): Promise<void> {
  try {
    await putAuditRow(db, event);
  } catch (err) {
    // The row is dated when it is written (the database allows no other date).
    const metadata = { ...event.metadata, occurred_at: new Date().toISOString() };
    const late = { ...event, metadata };
    try {
      const boss = jobQueue();
      if (!boss) throw new Error('the job queue is not running', { cause: err });
      await boss.createQueue(AUDIT_RETRY_QUEUE, QUEUE_RETENTION);
      await boss.send(AUDIT_RETRY_QUEUE, late, RETRY);
    } catch (queueErr) {
      // Neither took it: the log is the last place that can keep it.
      console.error(
        `[Audit] Failed to write or queue an audit event (${(err as Error)?.message ?? err}; ` +
          `${(queueErr as Error)?.message ?? queueErr}):`,
        JSON.stringify(late),
      );
    }
  }
}

/** Write the queued rows on this instance. */
export function startAuditRetryWorker(): void {
  onJobQueueStart(async (boss: JobQueue) => {
    await boss.createQueue(AUDIT_RETRY_QUEUE, QUEUE_RETENTION);
    await boss.work<TenantAuditEvent>(AUDIT_RETRY_QUEUE, async ([j]) => {
      await runOutsideTenantContext(() => putAuditRow(getDb(), j!.data, j!.id));
    });
  });
}
