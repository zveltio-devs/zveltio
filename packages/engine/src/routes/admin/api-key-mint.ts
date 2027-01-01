import type { Context, Env } from 'hono';
import { z } from 'zod';
import type { Database } from '../../db/index.js';
import { keepOnlyIfSignedIn, type SessionSource } from '../../lib/admin-guard.js';
import { auditLog } from '../../lib/audit.js';
import { toJsonb } from '../../lib/jsonb.js';
import { currentApiKeyHashVersion, generateApiKey, hashApiKey } from '../../lib/security/index.js';
import { getCurrentDomain } from '../../lib/tenancy/index.js';
import type { RequestUser } from '../data.js';

/**
 * Mint a key for `issuer` in the acting tenant. The raw key is in the answer
 * once and never again; the hash never is.
 */
export async function mintApiKey(
  c: Context,
  auth: SessionSource,
  db: Database,
  issuer: string,
  fields: {
    name: string;
    scopes: Array<{ collection: string; actions: string[] }>;
    rate_limit: number | null;
    expires_at: Date | null;
    rls_bypass: boolean;
    member_issued: boolean;
  },
) {
  const rawKey = generateApiKey();
  // The helper `validateApiKey()` checks with: a hash written out here would
  // one day differ from it, and no key made here would be valid.
  const keyHash = await hashApiKey(rawKey);
  const apiKey = await db
    .insertInto('zv_api_keys')
    .values({
      ...fields,
      key_hash: keyHash,
      key_hash_version: currentApiKeyHashVersion(),
      key_prefix: rawKey.substring(0, 12),
      // `::text::jsonb`, not `JSON.stringify` alone — see lib/jsonb.ts.
      // Bound as a plain string this landed as a jsonb STRING, so
      // `scopes @> '[...]'` matched nothing and `scopes ? 'x'` was false.
      scopes: toJsonb(fields.scopes),
      created_by: issuer,
      is_active: true,
      request_count: 0,
      tenant_id: getCurrentDomain(),
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  await keepOnlyIfSignedIn(c, auth, db, () =>
    db.updateTable('zv_api_keys').set({ is_active: false }).where('id', '=', apiKey.id).execute(),
  );
  // Not `...apiKey`: `returningAll()` hands back `key_hash`, a credential-adjacent
  // value nobody needs that would then sit in devtools, network captures and
  // client-side error reports. It is an HMAC keyed with the server secret, so not
  // brute-forceable without it — the case for dropping it is that nothing needs it.
  const { key_hash: _discardedHash, ...safe } = apiKey;
  return { ...safe, key: rawKey };
}

/** The body of `POST /api/api-keys` and `POST /api/admin/api-keys`. */
export const newApiKeyBody = z.object({
  name: z.string().min(1),
  scopes: z
    .array(
      z.object({
        collection: z.string(),
        actions: z.array(z.string()),
      }),
    )
    .default([]),
  // The key's own limit, requests per hour; null = none. Counted next to
  // the tier's and god's `apikey:<id>` override, so it only tightens.
  rate_limit: z.number().int().min(1).max(1_000_000).nullable().default(null),
  expires_at: z.string().optional(),
  /**
   * Exempt this key from row-level security.
   *
   * This defaulted to TRUE, so the ordinary way of creating an API key —
   * a name and some scopes — produced a credential that row policies did
   * not apply to. The reason given was that it matched the behaviour keys
   * already had, which is a fair thing to preserve for keys that already
   * existed and a poor thing to hand to every new one: the person
   * clicking "create key" is not told they are opting out of the
   * collection's row policies, and nothing in the UI says so afterwards.
   *
   * Defaults to false now. The cost is real and worth stating: a key
   * against a collection whose policies are identity-based (`user_id`,
   * `owner`) matches no rows, because a machine credential has no
   * identity for the policy to compare against — so such a key returns an
   * empty list rather than an error. Set `rls_bypass: true` explicitly
   * for those, which is the case the flag exists for.
   */
  rls_bypass: z.boolean().default(false),
});

/** The one handler behind both paths: a copy dropped `rls_bypass` and answered the key's hash. */
export const createApiKey =
  (db: Database, auth: SessionSource) =>
  async (c: Context<Env, string, { out: { json: z.output<typeof newApiKeyBody> } }>) => {
    const user = c.get('user') as RequestUser;
    const { name, scopes, rate_limit, expires_at, rls_bypass } = c.req.valid('json');

    const minted = await mintApiKey(c, auth, db, user.id, {
      name,
      scopes,
      rate_limit,
      rls_bypass,
      expires_at: expires_at ? new Date(expires_at) : null,
      member_issued: false,
    });

    await auditLog(db, {
      type: 'api_key.created',
      userId: user.id,
      resourceId: minted.id,
      resourceType: 'api_key',
      metadata: { name, scopes },
    });
    return c.json(minted);
  };
