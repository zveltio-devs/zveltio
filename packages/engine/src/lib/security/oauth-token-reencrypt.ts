/**
 * Seal every OAuth access and refresh token in `account` under the auth secret.
 *
 * Better Auth encrypts these two columns when `account.encryptOAuthTokens` is
 * on (lib/auth.ts), with the same key and envelope as the two-factor secret
 * (`$ba$<version>$` under `BETTER_AUTH_SECRETS`, bare hex under the one
 * `BETTER_AUTH_SECRET`), and decrypts on read in `/get-access-token`,
 * `/refresh-token` and `/account-info`. It never rewrites a stored value, so
 * rows written before the switch stayed plaintext. This pass runs at every boot
 * (beside the two-factor one) and:
 *
 * - encrypts a plaintext value. A value is ciphertext when a held secret
 *   decrypts it. One that none does is plaintext unless it has the shape of
 *   ciphertext — a `$ba$` tag, or bare lowercase hex of even length and at least
 *   82 digits (24-byte nonce, 16-byte tag, one byte of data): that one was
 *   sealed under a secret this replica no longer holds, so it is left as it is
 *   and reported, never wrapped again.
 * - moves a value under an older held version to the current one, so a
 *   rotation can drop that version (DR-17). Only forward: a value under the
 *   current version or a higher one stays, so two replicas whose lists name
 *   different current versions (rotation step 1) do not rewrite each other's
 *   rows on every boot. Versions therefore have to grow from one rotation to
 *   the next.
 * - leaves a value tagged with a version this replica does not hold (another
 *   replica may hold it) and reports it.
 *
 * Rerun-safe: a value already sealed under the current key is left alone.
 * Replicas and live sign-ins: the UPDATE is conditional on both values being
 * what this pass read; a row changed meanwhile is skipped and the next boot
 * retries.
 *
 * `idToken` is not touched: Better Auth stores and returns it as it is.
 */

import { symmetricDecrypt, symmetricEncrypt } from 'better-auth/crypto';
import { type RawBuilder, sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { betterAuthKey } from './auth-secret.js';

export interface OAuthTokenReencryptResult {
  /** Rows rewritten (plaintext sealed, or moved to the current version). */
  sealed: number;
  /** Tokens per `$ba$<version>$` tag this replica does not hold (left untouched). */
  unheld: Record<number, number>;
  /** Tokens with the shape of ciphertext that no held secret decrypts (left untouched). */
  undecryptable: number;
  /** Rows changed by someone else between read and write (retried next boot). */
  skipped: number;
}

const BATCH = 500;
const MIN_SEALED_HEX = 82;
const looksSealed = (v: string) =>
  v.startsWith('$ba$') ||
  (v.length >= MIN_SEALED_HEX && v.length % 2 === 0 && /^[0-9a-f]+$/.test(v));
const versionOf = (v: string) => {
  const m = /^\$ba\$(\d+)\$/.exec(v)?.[1];
  return m === undefined ? null : Number(m);
};

/**
 * Rows with a token that may need work, so a boot with nothing to do reads
 * nothing. Under the list: anything not under the current tag. Under the one
 * secret: anything without the shape of Better Auth's bare hex.
 * ponytail: without the list, a plaintext token that has that shape is taken
 * for ciphertext; no provider we know issues one.
 */
function candidates(tag: string | null): RawBuilder<unknown> {
  const needs = (col: 'accessToken' | 'refreshToken') =>
    tag
      ? sql`(${sql.ref(col)} <> '' AND ${sql.ref(col)} NOT LIKE ${`${tag}%`})`
      : sql`(${sql.ref(col)} <> '' AND (${sql.ref(col)} !~ '^[0-9a-f]+$'
              OR length(${sql.ref(col)}) < ${MIN_SEALED_HEX} OR length(${sql.ref(col)}) % 2 = 1))`;
  return sql`(${needs('accessToken')} OR ${needs('refreshToken')})`;
}

export async function reencryptOAuthTokens(db: Database): Promise<OAuthTokenReencryptResult> {
  const result: OAuthTokenReencryptResult = { sealed: 0, unheld: {}, undecryptable: 0, skipped: 0 };
  const { key, current, tag, unheldVersion } = betterAuthKey();

  const seal = async (value: string | null): Promise<string | null | 'unheld' | 'lost'> => {
    if (!value) return value;
    if (unheldVersion(value) !== null) return 'unheld';
    const version = versionOf(value);
    if (version !== null && current !== null && version >= current) return value;
    let plain: string;
    try {
      plain = await symmetricDecrypt({ key, data: value });
    } catch {
      return looksSealed(value) ? 'lost' : symmetricEncrypt({ key, data: value });
    }
    // Under the one secret an untagged ciphertext is already current.
    return current === null ? value : symmetricEncrypt({ key, data: plain });
  };

  let after = '';
  for (;;) {
    const { rows } = await sql<{
      id: string;
      accessToken: string | null;
      refreshToken: string | null;
    }>`
      SELECT id, "accessToken", "refreshToken" FROM account
       WHERE id > ${after} AND ${candidates(tag)}
       ORDER BY id LIMIT ${BATCH}
    `.execute(db);
    if (rows.length === 0) break;
    after = rows[rows.length - 1]!.id;

    for (const row of rows) {
      // Each column moves on its own: one left as it is does not hold the other back.
      const [access, refresh] = await Promise.all(
        [row.accessToken, row.refreshToken].map(async (old) => {
          const v = await seal(old);
          if (v === 'lost') result.undecryptable++;
          if (v === 'unheld') {
            const version = unheldVersion(old!)!;
            result.unheld[version] = (result.unheld[version] ?? 0) + 1;
          }
          return v === 'unheld' || v === 'lost' ? old : v;
        }),
      );
      if (access === row.accessToken && refresh === row.refreshToken) continue;
      const { rows: updated } = await sql`
        UPDATE account SET "accessToken" = ${access}, "refreshToken" = ${refresh}
         WHERE id = ${row.id}
           AND "accessToken" IS NOT DISTINCT FROM ${row.accessToken}
           AND "refreshToken" IS NOT DISTINCT FROM ${row.refreshToken}
        RETURNING id
      `.execute(db);
      if (updated.length > 0) result.sealed++;
      else result.skipped++;
    }
  }
  return result;
}

/**
 * Boot wrapper: reports, never blocks the boot (as the two-factor pass). No
 * line carries a token value.
 */
export async function reencryptOAuthTokensAtBoot(db: Database): Promise<void> {
  try {
    const { sealed, unheld, undecryptable, skipped } = await reencryptOAuthTokens(db);
    if (sealed > 0) {
      console.log(`✅ [auth] sealed OAuth tokens of ${sealed} account(s) under the current secret`);
    }
    for (const [version, n] of Object.entries(unheld)) {
      console.warn(
        `⚠️  [auth] ${n} OAuth token(s) were written under BETTER_AUTH_SECRETS version ${version}, ` +
          'which this replica does not hold: add it to BETTER_AUTH_SECRETS, or those accounts ' +
          'sign in again to get new tokens',
      );
    }
    if (undecryptable > 0) {
      console.warn(
        `⚠️  [auth] ${undecryptable} OAuth token(s) decrypt under no secret in ` +
          'BETTER_AUTH_SECRETS or BETTER_AUTH_SECRET and were left as they are; put the secret ' +
          'that wrote them back, or those accounts sign in again to get new tokens',
      );
    }
    if (skipped > 0) {
      console.warn(
        `[auth] ${skipped} account row(s) changed during OAuth token sealing; next boot retries`,
      );
    }
  } catch (err) {
    // Best-effort: null says the count is unknown, never zero.
    let left: number | null = null;
    try {
      const r = await sql<{ n: number }>`
        SELECT count(*)::int AS n FROM account WHERE ${candidates(betterAuthKey().tag)}
      `.execute(db);
      left = r.rows[0]?.n ?? 0;
    } catch {
      left = null;
    }
    console.warn(
      `[auth] could not seal OAuth tokens (${(err as Error).message}); ` +
        `${left ?? 'an unknown number of'} account row(s) may still hold a token in the clear or under an older secret; ` +
        'next boot retries',
    );
  }
}
