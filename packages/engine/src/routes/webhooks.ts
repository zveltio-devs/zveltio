/**
 * Every handler reads through `reqDb(c, db)`, never the bare pool.
 *
 * Two reasons, and the second is the one that was costing something. The pool
 * escapes RLS: `zv_webhooks` carries `tenant_id` and a policy, but a query on
 * the pool runs as the engine's own role, so the explicit `where tenant_id = …`
 * was the ONLY thing standing between tenants here. And a pool query issued
 * while the request already holds its tenant transaction is a SECOND connection
 * — at `c = DB_POOL_MAX` every connection is held by such a transaction and the
 * second can never arrive, so the instance stops rather than slows. This route
 * asked for four.
 *
 * The `where tenant_id` clauses stay: belt AND braces now, and they still let
 * the planner use the composite indexes.
 */

import { type Context, Hono } from 'hono';
import { sql } from 'kysely';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import type { Database } from '../db/index.js';
import { holdsRole, isTenantAdmin, DEFAULT_RUN_AS_ROLE } from '../lib/tenancy/index.js';
import { reqDb, tenantId } from '../lib/route-db.js';
import { validatePublicUrl } from '../lib/edge-functions/safe-fetch.js';
import { isEncryptedValue, maybeEncrypt, maybeDecrypt } from '../lib/data/index.js';
import {
  enqueueReplay,
  type WebhookJob,
  WebhookManager,
  webhookSecretAad,
} from '../lib/webhooks.js';
import { requireCollections } from '../lib/data/index.js';
import { guardAdmin } from '../lib/admin-guard.js';
import { auditLog } from '../lib/audit.js';
import { MASK, maskValues, unmaskValues } from '../lib/security/index.js';
import { paging } from '../lib/utils.js';

// The fields, with no defaults. A PATCH validates against these, partial:
// zod 4 applies a `.default()` inside `.partial()`, so a PATCH naming only the
// URL wrote `collections: []` (every collection), `active: true`, the default
// method, headers, retries and timeout over the stored ones.
const WebhookFields = z.object({
  name: z.string().min(1),
  url: z.string().url(),
  method: z.enum(['POST', 'PUT', 'PATCH']),
  headers: z.record(z.string(), z.string()),
  // The names a write announces, and `*` for all three. Any other name matches
  // no write, so the webhook would be stored, shown active, and never deliver.
  events: z.array(z.enum(['insert', 'update', 'delete', '*'])).min(1),
  collections: z.array(z.string()),
  active: z.boolean(),
  // Not ciphertext: `maybeEncrypt` would keep it as given and deliveries would
  // be signed with its plaintext, copied from wherever it was read (A14).
  secret: z
    .string()
    .refine(
      (s): boolean => !isEncryptedValue(s),
      'secret: a value cannot start with "enc:v1:" or "enc:v2:"',
    )
    .optional(),
  retry_attempts: z.number().int().min(0).max(10),
  timeout: z.number().int().min(1000).max(30000),
  // ADR 0004: the role its payloads are read as.
  run_as_role: z.string().min(1),
});

/** A new webhook: the fields, with the defaults a create fills in. */
const WebhookSchema = WebhookFields.extend({
  method: WebhookFields.shape.method.default('POST'),
  headers: WebhookFields.shape.headers.default({}),
  collections: WebhookFields.shape.collections.default([]),
  active: WebhookFields.shape.active.default(true),
  retry_attempts: WebhookFields.shape.retry_attempts.default(3),
  timeout: WebhookFields.shape.timeout.default(5000),
  // The tenant's member role when none is chosen.
  run_as_role: WebhookFields.shape.run_as_role.default(DEFAULT_RUN_AS_ROLE),
});

/** An edit: only the fields it names, never a default. */
export const WebhookPatchSchema = WebhookFields.partial();

/**
 * A webhook's role must be one its saver holds in this tenant (ADR 0004), on
 * every save: re-pointing a webhook that reads as a role the editor lacks
 * sends that role's view to the editor's URL. `null` (deleted) asks nothing.
 */
async function refuseRunAsRole(userId: string, role: string | null): Promise<Response | null> {
  if (role === null || (await holdsRole(userId, role))) return null;
  return Response.json(
    { error: `run_as_role "${role}": a webhook reads as a role you hold in this tenant` },
    { status: 403 },
  );
}

/** What a webhook names besides `*`, which is every collection, as an empty list is. */
const namedCollections = (collections: string[] | undefined) =>
  (collections ?? []).filter((n) => n !== '*');

function generateWebhookSecret(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/** Headers answered as stored: they describe the request. Any other may hold an API key. */
const OPEN_HEADERS = new Set(['accept', 'accept-language', 'content-type', 'user-agent']);
const isOpenHeader = (name: string) => OPEN_HEADERS.has(name.toLowerCase());

// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
export function webhooksRoutes(db: Database, auth: any): Hono {
  const app = new Hono();

  app.use('*', async (c, next) => {
    const user = await guardAdmin(c, auth, isTenantAdmin);
    if (user instanceof Response) return user;
    c.set('user', user);
    await next();
  });

  /** The webhook as the API answers it: neither its secret nor its headers' values in plain text. */
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  function maskSecret(webhook: any): any {
    if (!webhook) return webhook;
    return {
      ...webhook,
      secret: webhook.secret ? MASK : null,
      headers: maskValues(webhook.headers, isOpenHeader),
    };
  }

  const maskedHeader = (name: string) => ({
    error: `The header "${name}" has no stored value to keep. Enter its value again.`,
  });

  /** Who changed where this tenant's records are sent. Names only: a URL or a header may hold a key. */
  const audit = (
    c: Context,
    action: 'create' | 'update' | 'delete' | 'rotate_secret',
    webhook: { id: string; name: string },
    metadata: Record<string, unknown> = {},
  ) =>
    auditLog(db, {
      type: 'settings.changed',
      userId: (c.get('user') as { id: string }).id,
      resourceType: 'webhook',
      resourceId: webhook.id,
      metadata: { action, name: webhook.name, ...metadata },
    }).catch((err: Error) => {
      console.warn(`[webhooks] ${action} audit write failed:`, err.message);
    });

  // ── Dead-letter list ────────────────────────────────────────────────────
  //
  // A delivery whose job used its last retry (ADR 0035): its row says so, with
  // the attempt past `max_attempts` and nothing delivered. Read through the
  // request's tenant, so one firm's admin sees and replays its own only. Rows
  // written before the delivery queue moved to pg-boss carry no event id and
  // cannot be replayed as an event; they are not listed.
  const deadLetters = (c: Parameters<typeof reqDb>[0], limit?: number) => {
    let q = reqDb(c, db)
      .selectFrom('zvd_webhook_deliveries as d')
      .innerJoin('zvd_webhooks as w', 'w.id', 'd.webhook_id')
      .select([
        'd.id',
        'd.webhook_id',
        'd.event_id',
        'd.payload',
        'd.url',
        'd.method',
        'd.attempt',
        'd.status',
        'd.error',
        'd.created_at',
        'w.retry_attempts',
      ])
      .where('d.tenant_id', '=', tenantId(c))
      .where('d.event_id', 'is not', null)
      .where('d.delivered_at', 'is', null)
      .whereRef('d.attempt', '>', 'd.max_attempts')
      .orderBy('d.created_at', 'desc');
    if (limit) q = q.limit(limit);
    return q.execute();
  };

  // GET /dlq — abandoned deliveries, newest first. Declared before `/:id` so
  // the param route does not capture "dlq".
  app.get('/dlq', async (c) => {
    const { limit } = paging(undefined, c.req.query('limit'), 50, 500);
    const rows = await deadLetters(c, limit);
    const entries = rows.map((r) => {
      const p = r.payload as Record<string, unknown>;
      return {
        deliveryId: r.id,
        webhookId: r.webhook_id,
        eventId: r.event_id,
        sequence: p.sequence,
        event: p.event,
        collection: p.collection,
        data: p.data,
        timestamp: p.timestamp,
        url: r.url,
        method: r.method,
        attempt: r.attempt,
        status: r.status,
        error: r.error,
      };
    });
    return c.json({ entries, available: true });
  });

  // POST /dlq/replay — a new job for each abandoned delivery, with the full
  // retry budget again: the endpoint being back is a new situation. The same
  // event id, so a receiver that did get it once can tell. Each row is claimed
  // by setting its attempt back to 0 in the statement that finds it, so a
  // replay running at the same time finds it no longer abandoned and queues it
  // not again; the job writes its outcome over it.
  //
  // The job carries the role's view the row stored (`shaped`): the record as
  // written is in no table an admin reads. A row whose attempt failed before
  // that view was taken holds no record, and stays listed.
  app.post('/dlq/replay', async (c) => {
    const trx = reqDb(c, db);
    const rows = await trx
      .updateTable('zvd_webhook_deliveries as d')
      .from('zvd_webhooks as w')
      .set({ attempt: 0 })
      .whereRef('w.id', '=', 'd.webhook_id')
      .where('d.tenant_id', '=', tenantId(c))
      .where('d.event_id', 'is not', null)
      .where('d.delivered_at', 'is', null)
      .whereRef('d.attempt', '>', 'd.max_attempts')
      .where(sql<boolean>`jsonb_typeof(d.payload->'data') = 'object'`)
      .returning(['d.webhook_id', 'd.event_id', 'd.payload', 'w.retry_attempts'])
      .execute();
    for (const r of rows) {
      const p = r.payload as Omit<WebhookJob, 'tenantId' | 'webhookId' | 'eventId'> & {
        id: string;
      };
      await enqueueReplay(
        trx,
        {
          tenantId: tenantId(c),
          webhookId: r.webhook_id,
          eventId: r.event_id as string,
          sequence: p.sequence,
          event: p.event,
          collection: p.collection,
          data: p.data,
          timestamp: p.timestamp,
          shaped: true,
        },
        r.retry_attempts ?? 3,
      );
    }
    return c.json({ replayed: rows.length });
  });

  // GET / — List all webhooks
  app.get('/', async (c) => {
    const webhooks = await reqDb(c, db)
      .selectFrom('zvd_webhooks')
      .selectAll()
      .where('tenant_id', '=', tenantId(c))
      .orderBy('created_at', 'desc')
      .execute();
    return c.json({ webhooks: webhooks.map(maskSecret) });
  });

  // GET /:id — Get webhook
  app.get('/:id', async (c) => {
    const webhook = await reqDb(c, db)
      .selectFrom('zvd_webhooks')
      .selectAll()
      .where('id', '=', c.req.param('id'))
      .where('tenant_id', '=', tenantId(c))
      .executeTakeFirst();
    if (!webhook) return c.json({ error: 'Webhook not found' }, 404);
    return c.json({ webhook: maskSecret(webhook) });
  });

  // POST / — Create webhook
  app.post('/', zValidator('json', WebhookSchema), async (c) => {
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const user = c.get('user') as any;
    const data = c.req.valid('json');
    const roleDenial = await refuseRunAsRole(user.id, data.run_as_role);
    if (roleDenial) return roleDenial;
    await requireCollections(reqDb(c, db), namedCollections(data.collections), 'collections');

    // SSRF protection: reject URLs targeting internal/private networks
    try {
      validatePublicUrl(data.url);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'Invalid webhook URL' }, 400);
    }

    const headers = unmaskValues(data.headers, null);
    if ('unknown' in headers) return c.json(maskedHeader(headers.unknown), 400);

    // Auto-generate secret if not provided — always sign deliveries
    const secret = data.secret || generateWebhookSecret();

    // Encrypt the signing secret with FIELD_ENCRYPTION_KEY before
    // persisting. The plaintext is returned ONCE to the admin via the
    // response so they can configure the receiving service; from then
    // on the DB column holds enc:v2:... ciphertext. WebhookManager
    // decrypts in memory just before each delivery.
    // Sealed to the row (ADR 0059): its id is chosen here, before the INSERT.
    const id = crypto.randomUUID();
    const encryptedSecret = (await maybeEncrypt(
      secret,
      true,
      webhookSecretAad(tenantId(c), id),
    )) as string;

    const webhook = await reqDb(c, db)
      .insertInto('zvd_webhooks')
      .values({
        ...data,
        id,
        secret: encryptedSecret,
        created_by: user.id,
        tenant_id: tenantId(c),
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await audit(c, 'create', webhook, {
      events: data.events,
      collections: data.collections,
      run_as_role: webhook.run_as_role,
    });

    // Return plaintext secret only on creation — subsequent GETs return masked value
    return c.json({ webhook: maskSecret(webhook), secret, _secret_shown_once: true }, 201);
  });

  // PATCH /:id — Update webhook
  app.patch('/:id', zValidator('json', WebhookPatchSchema), async (c) => {
    const data = c.req.valid('json');
    const current = await reqDb(c, db)
      .selectFrom('zvd_webhooks')
      .select(['run_as_role', 'headers', 'collections', 'url'])
      .where('id', '=', c.req.param('id'))
      .where('tenant_id', '=', tenantId(c))
      .executeTakeFirst();
    if (!current) return c.json({ error: 'Webhook not found' }, 404);
    const roleDenial = await refuseRunAsRole(
      (c.get('user') as { id: string }).id,
      data.run_as_role ?? current.run_as_role,
    );
    if (roleDenial) return roleDenial;
    await requireCollections(
      reqDb(c, db),
      namedCollections(data.collections),
      'collections',
      400,
      (current.collections ?? []) as string[],
    );
    // SSRF protection on URL update
    if (data.url) {
      try {
        validatePublicUrl(data.url);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : 'Invalid webhook URL' }, 400);
      }
    }
    // A value the answers mask stays with the server it was entered for, as a
    // virtual source's credential does: on another one it is entered again.
    const stored = (current.headers ?? {}) as Record<string, string>;
    const moved = data.url && URL.parse(data.url)?.origin !== URL.parse(current.url)?.origin;
    const asked = Object.entries(data.headers ?? stored)
      .filter(([name, value]) => !isOpenHeader(name) && (!data.headers || value === MASK))
      .map(([name]) => `"${name}"`);
    if (moved && asked.length > 0) {
      return c.json(
        {
          error: `The webhook moves to another server: send "headers" with the values of ${asked.join(', ')} again, or without them.`,
        },
        400,
      );
    }
    const headers = data.headers && unmaskValues(data.headers, stored);
    if (headers && 'unknown' in headers) return c.json(maskedHeader(headers.unknown), 400);
    // Encrypt the secret if the caller is rotating it through PATCH —
    // same pattern as POST /. Without this branch a PATCH would write
    // plaintext over the encrypted column and leak the signing key.
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const toSet: Record<string, any> = {
      ...data,
      ...(headers ? { headers: headers.values } : {}),
      updated_at: new Date(),
    };
    // Never write the mask back over the secret it stands for.
    //
    // `maskSecret` replaces the stored value with MASK on the way out, and the
    // Studio's edit dialog put that string straight into its form field — so
    // saving a webhook after changing only its URL re-signed every future
    // delivery with the literal bullet characters, and every receiver's HMAC
    // check started failing, silently. `routes/settings.ts` has defended against
    // exactly this since secrets were masked there; this route had not.
    if (data.secret === MASK) {
      delete toSet.secret;
    } else if (typeof data.secret === 'string' && data.secret.length > 0) {
      toSet.secret = (await maybeEncrypt(
        data.secret,
        true,
        webhookSecretAad(tenantId(c), c.req.param('id')),
      )) as string;
    }
    const webhook = await reqDb(c, db)
      .updateTable('zvd_webhooks')
      .set(toSet)
      .where('id', '=', c.req.param('id'))
      .where('tenant_id', '=', tenantId(c))
      .returningAll()
      .executeTakeFirst();

    if (!webhook) return c.json({ error: 'Webhook not found' }, 404);
    await audit(c, 'update', webhook, {
      changes: Object.keys(toSet).filter((k) => k !== 'updated_at'),
    });
    return c.json({ webhook: maskSecret(webhook) });
  });

  // DELETE /:id — Delete webhook
  app.delete('/:id', async (c) => {
    // DELETE ... RETURNING so a missing/cross-tenant id yields `undefined`
    // (→ 404) instead of a truthy DeleteResult. numDeletedRows is unreliable on
    // the Bun SQL dialect, so gate on the returned row like the other handlers.
    const deleted = await reqDb(c, db)
      .deleteFrom('zvd_webhooks')
      .where('id', '=', c.req.param('id'))
      .where('tenant_id', '=', tenantId(c))
      .returning(['id', 'name'])
      .executeTakeFirst();
    if (!deleted) return c.json({ error: 'Webhook not found' }, 404);
    await audit(c, 'delete', deleted);
    return c.json({ success: true });
  });

  // GET /:id/deliveries — Delivery logs
  app.get('/:id/deliveries', async (c) => {
    const { limit = '50' } = c.req.query();
    const deliveries = await reqDb(c, db)
      .selectFrom('zvd_webhook_deliveries')
      .selectAll()
      .where('webhook_id', '=', c.req.param('id'))
      .where('tenant_id', '=', tenantId(c))
      .orderBy('created_at', 'desc')
      .limit(paging(undefined, limit, 50, 500).limit)
      .execute();
    return c.json({ deliveries });
  });

  // POST /:id/rotate-secret — Generate a new signing secret
  app.post('/:id/rotate-secret', async (c) => {
    const newSecret = generateWebhookSecret();
    const encryptedNew = (await maybeEncrypt(
      newSecret,
      true,
      webhookSecretAad(tenantId(c), c.req.param('id')),
    )) as string;
    const webhook = await reqDb(c, db)
      .updateTable('zvd_webhooks')
      .set({ secret: encryptedNew, updated_at: new Date() })
      .where('id', '=', c.req.param('id'))
      .where('tenant_id', '=', tenantId(c))
      .returningAll()
      .executeTakeFirst();
    if (!webhook) return c.json({ error: 'Webhook not found' }, 404);
    await audit(c, 'rotate_secret', webhook);
    return c.json({ secret: newSecret, webhook: maskSecret(webhook) });
  });

  // POST /:id/test — Test webhook
  app.post('/:id/test', async (c) => {
    const webhook = await reqDb(c, db)
      .selectFrom('zvd_webhooks')
      .selectAll()
      .where('id', '=', c.req.param('id'))
      .where('tenant_id', '=', tenantId(c))
      .executeTakeFirst();

    if (!webhook) return c.json({ error: 'Webhook not found' }, 404);

    // The delivery a real event gets: its header filter, signature, SSRF guard,
    // timeout and body cap. This route kept its own copy of each, with another
    // header list, so a test dropped x-api-key that real deliveries send.
    let secret: string | null = null;
    try {
      if (webhook.secret) {
        const plain = await maybeDecrypt(
          webhook.secret,
          true,
          webhookSecretAad(tenantId(c), webhook.id),
        );
        secret = typeof plain === 'string' ? plain : null;
      }
    } catch (err) {
      return c.json({ success: false, error: (err as Error).message });
    }
    const out = await WebhookManager.deliver({
      id: crypto.randomUUID(),
      sequence: 0,
      event: 'test',
      collection: 'test',
      data: { message: 'Test webhook from Zveltio' },
      timestamp: new Date().toISOString(),
      url: webhook.url,
      method: webhook.method || 'POST',
      headers: (webhook.headers as Record<string, string> | null) ?? {},
      secret,
      timeout: webhook.timeout || 5000,
    });
    return c.json({
      success: out.ok,
      status: out.status,
      ...(out.error ? { error: out.error } : {}),
    });
  });

  return app;
}
