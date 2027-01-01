/**
 * The audit anchor against a real object store (ADR 0060 decision 5). The fake
 * store in audit-anchor.test.ts answers what we think S3 answers; this one is
 * the store production runs. Gated on S3_ENDPOINT, like storage-s3.test.ts: the
 * CI step that starts SeaweedFS runs it, and a skip there is a failure.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { _settleAuditWrites, type AuditEventType } from '../../lib/audit.js';
import { anchorAuditChains, anchorName, verifyAnchor } from '../../lib/audit-anchor.js';
import { asAuditOwner, asTenant, getTestApp, harnessAvailable } from '../../testing/app-harness.js';

const d = harnessAvailable() && process.env.S3_ENDPOINT ? describe : describe.skip;
const TAG = `anchors3-${crypto.randomUUID().slice(0, 8)}`;
const tenant = crypto.randomUUID();

d('the audit anchor on an object store', () => {
  let db: Database;
  const saved = process.env.AUDIT_ANCHOR_TARGET;
  const s3 = new Bun.S3Client({
    bucket: process.env.S3_BUCKET,
    endpoint: process.env.S3_ENDPOINT,
    region: process.env.S3_REGION,
    accessKeyId: process.env.S3_ACCESS_KEY,
    secretAccessKey: process.env.S3_SECRET_KEY,
  });
  const keys = async () =>
    ((await s3.list({ prefix: `${TAG}/` })).contents ?? []).map((o) => o.key).sort();
  const chain = async () => {
    const r = await verifyAnchor(db);
    return 'chains' in r ? r.chains.find((c) => c.tenant_id === tenant) : r;
  };

  beforeAll(async () => {
    ({ db } = await getTestApp());
    process.env.AUDIT_ANCHOR_TARGET = `s3://${process.env.S3_BUCKET}/${TAG}`;
    await sql`INSERT INTO zv_tenants (id, slug, name, status)
              VALUES (${tenant}::uuid, ${TAG}, ${TAG}, 'active')`.execute(db);
    for (const r of ['a', 'b', 'c']) {
      await asTenant(db, tenant, (trx) =>
        sql`INSERT INTO zv_audit_log (event_type, resource_id, tenant_id)
            VALUES (${`${TAG}.event` as AuditEventType}, ${r}, ${tenant}::uuid)`.execute(trx),
      );
    }
  });

  afterAll(async () => {
    if (saved === undefined) delete process.env.AUDIT_ANCHOR_TARGET;
    else process.env.AUDIT_ANCHOR_TARGET = saved;
    if (!db) return;
    await _settleAuditWrites();
    await asAuditOwner(db, async (trx) => {
      await sql`DELETE FROM zv_audit_log WHERE tenant_id = ${tenant}::uuid`.execute(trx);
      await sql`ALTER TABLE zv_audit_chain DISABLE TRIGGER zv_audit_chain_append_only`.execute(trx);
      await sql`DELETE FROM zv_audit_chain WHERE tenant_id = ${tenant}::uuid`.execute(trx);
      await sql`ALTER TABLE zv_audit_chain ENABLE TRIGGER zv_audit_chain_append_only`.execute(trx);
    });
    await sql`DELETE FROM zv_tenants WHERE id = ${tenant}::uuid`.execute(db);
    for (const k of await keys()) await s3.file(k).delete();
  });

  it('an empty prefix is missing; a write adds one object, and verify reads it back', async () => {
    expect(await verifyAnchor(db)).toEqual({ configured: true, missing: true });
    expect((await anchorAuditChains(db)).written).toBe(true);
    expect(await keys()).toHaveLength(1);
    expect(await chain()).toMatchObject({ status: 'ok', anchored: { seq: 3 } });
    await anchorAuditChains(db);
    expect(await keys()).toHaveLength(2);
  });

  it('a tail cut from the database is behind the stored anchor', async () => {
    await asAuditOwner(db, async (trx) => {
      await sql`DELETE FROM zv_audit_log WHERE id IN (
                  SELECT audit_id FROM zv_audit_chain
                   WHERE tenant_id = ${tenant}::uuid AND seq >= 2)`.execute(trx);
      await sql`ALTER TABLE zv_audit_chain DISABLE TRIGGER zv_audit_chain_append_only`.execute(trx);
      await sql`DELETE FROM zv_audit_chain
                 WHERE tenant_id = ${tenant}::uuid AND seq >= 2`.execute(trx);
      await sql`ALTER TABLE zv_audit_chain ENABLE TRIGGER zv_audit_chain_append_only`.execute(trx);
    });
    expect(await chain()).toMatchObject({ status: 'behind', anchored: { seq: 3 } });
  });

  it("an anchor the store wrote long after the anchor's own date fails verify", async () => {
    // The same anchor, dated three hours ago and stored now, under a prefix of its own.
    const [key] = await keys();
    const at = new Date(Date.now() - 3 * 3_600_000);
    const aged = { ...(await s3.file(key!).json()), at: at.toISOString() };
    await s3.write(`${TAG}/old/${anchorName(at.getTime())}`, JSON.stringify(aged));
    process.env.AUDIT_ANCHOR_TARGET = `s3://${process.env.S3_BUCKET}/${TAG}/old`;
    expect(await verifyAnchor(db)).toMatchObject({ error: expect.stringContaining('replaced') });
  });
});
