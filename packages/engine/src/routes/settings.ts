import { type Context, Hono } from 'hono';
import { guardAdmin } from '../lib/admin-guard.js';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import type { Database } from '../db/index.js';
import { toJsonb } from '../lib/jsonb.js';
import { sql } from 'kysely';
import {
  checkPermission,
  getCurrentDomainOrNull,
  isTimeZone,
  requireInstanceAdmin,
} from '../lib/tenancy/index.js';
import { auditLog } from '../lib/audit.js';
import { type FieldError, problem } from '../lib/problem.js';
import { effectiveTheme, themeContrast, themeSchema } from '../lib/theme.js';
import { requestSession } from '../middleware/session-prefetch.js';
import { secondFactorRefusal } from '../middleware/second-factor.js';
import { mapTiles } from '../lib/map-tiles.js';
import { modeOn, modeValue } from '../lib/operational-modes.js';
import {
  isTuningKey,
  parseTuning,
  refreshTuning,
  TUNING,
  tuning,
  type TuningKey,
} from '../lib/tuning.js';
import { encryptField } from '../lib/data/index.js';
import { ACCOUNT_MAIL_KEY, accountMailCatalogue, accountMailProblem } from '../lib/account-mail.js';
import { emailSource, isEmailConfigured, sendEmail } from '../lib/email.js';
import {
  isMailKey,
  mailSettingProblem,
  refreshMailSettings,
  SMTP_PASS_AAD,
  SMTP_PASS_KEY,
} from '../lib/mail-settings.js';
import {
  emailCodeSignIn,
  inMaintenance,
  isServiceKey,
  refreshServiceSettings,
  serviceSettingProblem,
} from '../lib/service-settings.js';

const TEST_MAIL_TIMEOUT_MS = 20_000;

/**
 * Settings whose value is a credential and must never be read back.
 *
 * `GET /api/settings` returned every row verbatim, so `smtp_pass` — the mail
 * account's password — came back in plaintext to anyone who could read
 * settings. Writable and readable are not the same question: an operator has to
 * SET the password, and nothing about that requires the API to hand it back
 * afterwards. It was returned only because the handler had no reason to treat
 * one key differently from another.
 *
 * Matched by suffix rather than by an exact list, so a `*_secret` or `*_token`
 * added later is covered on the day it lands. A list of exact names is a list
 * someone forgets to extend, which is how this one got here.
 */
const SECRET_SETTING_SUFFIXES = ['_pass', '_password', '_secret', '_token', '_api_key', '_key'];

/** Keys that end in a secret-looking suffix but are not secrets. */
const SECRET_SETTING_EXCEPTIONS = new Set(['public_key', 'storage_key_prefix']);

function isSecretSettingKey(key: string): boolean {
  if (SECRET_SETTING_EXCEPTIONS.has(key)) return false;
  return SECRET_SETTING_SUFFIXES.some((suffix) => key.endsWith(suffix));
}

/** What a configured secret reads back as. */
const MASKED_SECRET = '********';

/**
 * Report whether a secret is set without disclosing it.
 *
 * The Studio needs to render "configured" vs "not configured", which is the
 * only thing a settings screen legitimately needs. Returning a fixed-length
 * mask rather than one derived from the value keeps the length out of it too.
 */
function maskSecret(raw: unknown): string | null {
  const present =
    raw !== null && raw !== undefined && String(raw).replace(/^"|"$/g, '').trim() !== '';
  return present ? MASKED_SECRET : null;
}

// Security: only these keys can be written via the API.
// Internal/system keys that affect engine security are listed in READONLY_SETTINGS_KEYS.
function tuningRangeError(key: TuningKey): string {
  const k = TUNING[key];
  return `Setting "${key}" must be ${k.integer ? 'a whole number' : 'a number'} from ${k.min} to ${k.max}.`;
}

/** The value as it is stored: the mail password sealed, everything else as given. */
async function storedValue(key: string, value: unknown): Promise<ReturnType<typeof toJsonb>> {
  if (key === SMTP_PASS_KEY && typeof value === 'string' && value !== '') {
    return toJsonb(await encryptField(value, SMTP_PASS_AAD));
  }
  return toJsonb(value);
}

/** What this instance holds in memory of the settings just written; the others reload within 30 s. */
async function applyWritten(db: Database, keys: string[]): Promise<void> {
  const reload = async (what: string, run: (db: Database) => Promise<void>) =>
    run(db).catch((err) =>
      console.warn(
        `[${what}] reload after write failed; the 30 s reload will pick it up: ${String(err)}`,
      ),
    );
  if (keys.some(isTuningKey)) await reload('tuning', refreshTuning);
  if (keys.some(isMailKey)) await reload('mail', refreshMailSettings);
  if (keys.some(isServiceKey)) await reload('settings', refreshServiceSettings);
}

/** Why `value` cannot be stored under `key`, or null. `''` unsets the time zone. */
function valueRefusal(key: string, value: unknown): string | null {
  if (isTuningKey(key) && parseTuning(key, value) === null) return tuningRangeError(key);
  if (key === 'timezone' && value !== '' && !isTimeZone(value)) {
    return 'Setting "timezone" must be an IANA time zone, such as "Europe/Bucharest".';
  }
  if (isServiceKey(key)) return serviceSettingProblem(key, value);
  if (key === ACCOUNT_MAIL_KEY) return accountMailProblem(value);
  if ((key === 'site_url' || key === 'logo_url') && value !== '' && value !== null) {
    if (typeof value === 'string' && isHttpUrl(value)) return null;
    // A logo may be a file this instance serves.
    if (key === 'logo_url' && typeof value === 'string' && /^\/(?![/\\])/.test(value)) return null;
    return `Setting "${key}" must be an http:// or https:// address.`;
  }
  return isMailKey(key) ? mailSettingProblem(key, value) : null;
}

function isHttpUrl(value: string): boolean {
  return ['http:', 'https:'].includes(URL.parse(value)?.protocol ?? '');
}

const WRITABLE_SETTINGS_KEYS = new Set([
  // Branding & UI
  'branding',
  'company_name',
  'site_name',
  'site_url',
  'logo_url',
  'favicon_url',
  'theme',
  'support_email',
  'contact_email',
  'timezone',
  'date_format',
  'language',
  // Feature toggles (non-security)
  'maintenance_mode',
  'registration_enabled',
  // Live tuning (ADR 0067, lib/tuning.ts): range-checked below.
  ...Object.keys(TUNING),
  'allowed_file_types',
  // General
  'app_name',
  // Email configuration
  'smtp_host',
  'smtp_port',
  'smtp_from',
  'smtp_secure',
  'smtp_user',
  'smtp_pass',
  ACCOUNT_MAIL_KEY,
  // Security
  'two_factor_enabled',
  'breached_password_check',
  'email_code_sign_in',
  'member_api_keys',
]);

// These keys are system-managed and NEVER writable via the settings API.
const READONLY_SETTINGS_KEYS = new Set([
  'auth_secret',
  'jwt_secret',
  'encryption_key',
  'database_url',
  'redis_url',
  'internal_api_key',
  'webhook_signing_secret',
  'license_key',
  'engine_version',
  'schema_version',
  'marketplace_auth_token',
]);

/**
 * Whether public self-registration is allowed. Default FALSE — Zveltio is
 * app/intranet-first, not open-registration; an operator opts in by setting
 * `registration_enabled` = true. Read at request time so toggling takes effect
 * without a restart. Guards the public HTTP sign-up (routes/index.ts); admin
 * invitations create users in-process (auth.api.signUpEmail) and are unaffected.
 * The CLI create-god path is NOT: it signs up over HTTP, so it needs this open.
 */
export async function isRegistrationEnabled(db: Database): Promise<boolean> {
  // Env override wins over the DB setting — lets an operator force self-signup
  // on/off without DB access (12-factor), and lets test/CI enable it uniformly.
  const env = modeValue('ZVELTIO_REGISTRATION_ENABLED');
  if (env != null && env !== '') return modeOn('ZVELTIO_REGISTRATION_ENABLED');

  const row = await db
    .selectFrom('zv_settings')
    .select('value')
    .where('key', '=', 'registration_enabled')
    .executeTakeFirst()
    // fabricated-ok: falls to `return false` — registration stays CLOSED when the setting cannot be read, which is the refusing direction.
    .catch(() => null);
  if (!row) return false;
  const raw = (row as { value: unknown }).value;
  let v: unknown = raw;
  if (typeof raw === 'string') {
    try {
      v = JSON.parse(raw);
    } catch {
      v = raw;
    }
  }
  return v === true || v === 'true' || v === 1;
}

// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
export function settingsRoutes(db: Database, auth: any): Hono {
  const app = new Hono();

  // GET /public — Public settings (no auth required)
  // Security: double-guard — is_public flag AND explicit whitelist.
  // Even if a sensitive key is accidentally marked is_public, it won't be served.
  const PUBLIC_SETTINGS_WHITELIST = new Set([
    'branding',
    'company_name',
    'site_name',
    'site_url',
    'favicon_url',
    'support_email',
    'contact_email',
    'registration_enabled',
  ]);
  // What every page needs before anyone signs in: how it writes a date, the
  // name and the logo it carries. Served whatever their flag: Studio's settings
  // form saves them without one, so the flag stayed false and the form changed
  // nothing.
  const ALWAYS_PUBLIC = ['language', 'timezone', 'date_format', 'app_name', 'logo_url'];

  app.get('/public', async (c) => {
    const settings = await db
      .selectFrom('zv_settings')
      .selectAll()
      .where((eb) => eb.or([eb('is_public', '=', true), eb('key', 'in', ALWAYS_PUBLIC)]))
      .execute();

    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const result: Record<string, any> = {};
    for (const s of settings) {
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      const key = (s as any).key as string;
      if (!PUBLIC_SETTINGS_WHITELIST.has(key) && !ALWAYS_PUBLIC.includes(key)) continue;
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      const raw = (s as any).value;
      if (typeof raw === 'string') {
        try {
          result[key] = JSON.parse(raw);
        } catch {
          result[key] = raw;
        }
      } else {
        result[key] = raw;
      }
    }
    // Always report registration_enabled with its true default (false), even
    // when it isn't a stored is_public row, so the login UI shows/hides the
    // "Create Account" action correctly and never disagrees with the server gate.
    result.registration_enabled = await isRegistrationEnabled(db);
    // Whatever its flag: a page shows the notice from it, before anyone signs in.
    result.maintenance_mode = inMaintenance();
    // Offered only where the code can be sent.
    result.email_code_sign_in = emailCodeSignIn() && isEmailConfigured();
    // The tenant's own zone, where it set one (`PUT /api/tenants/current/timezone`),
    // over the instance's: the firm's dates are shown — and "today" taken — there.
    const domain = getCurrentDomainOrNull();
    if (domain) {
      const own = await db
        .selectFrom('zv_tenants')
        .select(sql<string | null>`settings->>'timezone'`.as('timezone'))
        .where('id', '=', domain)
        .executeTakeFirst();
      if (isTimeZone(own?.timezone)) result.timezone = own.timezone;
    }
    // Public by nature: every page applies it before anyone signs in. Read on
    // its own, tenant over instance, rather than through the is_public rows.
    result.theme = await effectiveTheme(db, domain);
    // Always present: null means the operator turned tiles off (ADR 0043).
    result.map_tiles = mapTiles();
    return c.json(result);
  });

  // All other settings require admin
  app.use('*', async (c, next) => {
    const user = await guardAdmin(c, auth, requireInstanceAdmin);
    if (user instanceof Response) return user;
    // Published on the context so the handlers below can name the actor. The
    // guard already resolved the session; asking again per handler would be a
    // second lookup for a fact this middleware is holding.
    c.set('user', user);
    await next();
  });

  // GET / — All settings
  app.get('/', async (c) => {
    const settings = await db.selectFrom('zv_settings').selectAll().orderBy('key').execute();

    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const result: Record<string, any> = {};
    for (const s of settings) {
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      const key = (s as any).key as string;
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      const raw = (s as any).value;

      if (isSecretSettingKey(key)) {
        result[key] = maskSecret(raw);
        continue;
      }

      if (typeof raw === 'string') {
        try {
          result[key] = JSON.parse(raw);
        } catch {
          result[key] = raw;
        }
      } else {
        result[key] = raw;
      }
    }
    return c.json(result);
  });

  // GET /tuning — The live tuning settings (ADR 0067): what is in force, and what
  // may be written. The list above holds only the rows somebody wrote.
  app.get('/tuning', (c) =>
    c.json({
      settings: (Object.keys(TUNING) as TuningKey[]).map((key) => ({
        key,
        value: tuning(key),
        ...TUNING[key],
      })),
    }),
  );

  // GET /account-mails — each mail about an account (lib/account-mail.ts): its own
  // words in every language and what may be put in it. What an administrator wrote
  // in their place is the `account_mail_texts` setting.
  app.get('/account-mails', (c) => c.json({ mails: accountMailCatalogue() }));

  // GET /email — whose mail server is in force. The `smtp_*` rows say only what
  // was saved: the environment's SMTP_HOST wins over them.
  app.get('/email', (c) => c.json({ source: emailSource() }));

  // POST /email/test — one message to the caller's own address through the
  // server in force, so what was saved can be tried. The refusal is the mail
  // server's own words: the administrator who set it is the one to read them.
  app.post('/email/test', async (c) => {
    const source = emailSource();
    if (!source) {
      throw problem('email_not_configured', 503, 'No mail server is set');
    }
    const { email } = c.get('user') as { email: string };
    const sent = sendEmail({
      to: email,
      subject: 'Zveltio test message',
      text: 'This message was sent from Settings to check the mail server. It works.',
      html: '<p>This message was sent from Settings to check the mail server. It works.</p>',
    }).then(
      () => null,
      (err: unknown) => (err instanceof Error ? err.message : String(err)),
    );
    // A host that never answers holds the transport for two minutes.
    const late = `The mail server did not answer within ${TEST_MAIL_TIMEOUT_MS / 1000} seconds`;
    const refusal = await Promise.race([sent, Bun.sleep(TEST_MAIL_TIMEOUT_MS).then(() => late)]);
    if (refusal) throw problem('email_test_failed', 502, refusal);
    return c.json({ sent_to: email, source });
  });

  // GET /:key — Get a single setting
  app.get('/:key', async (c) => {
    const setting = await db
      .selectFrom('zv_settings')
      .selectAll()
      .where('key', '=', c.req.param('key'))
      .executeTakeFirst();

    // An unset theme is not a missing resource: it means daisyUI's defaults,
    // answered as `null` like `GET /api/tenants/current/theme` (ADR 0076).
    if (!setting && c.req.param('key') === 'theme') return c.json({ key: 'theme', value: null });
    if (!setting) return c.json({ error: 'Setting not found' }, 404);

    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const raw = (setting as any).value;
    // Same mask as the list: reading one key by name used to hand back the
    // plaintext the list had stopped disclosing.
    const key = c.req.param('key');
    if (isSecretSettingKey(key)) return c.json({ key, value: maskSecret(raw) });
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    let parsed: any;
    if (typeof raw === 'string') {
      try {
        parsed = JSON.parse(raw);
      } catch {
        parsed = raw;
      }
    } else {
      parsed = raw;
    }
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    return c.json({ key: (setting as any).key, value: parsed });
  });

  /** Demanding a second factor of everyone starts with the person who demands it. */
  const requireOwnProof = async (c: Context): Promise<void> => {
    const session = await requestSession(c, auth);
    if (session && session.session.secondFactor !== true) {
      throw await secondFactorRefusal(session.user.id);
    }
  };

  // PUT /:key — Upsert a setting
  app.put(
    '/:key',
    zValidator('json', z.object({ value: z.any(), is_public: z.boolean().optional() })),
    async (c) => {
      const key = c.req.param('key');
      if (READONLY_SETTINGS_KEYS.has(key)) {
        return c.json(
          { error: `Setting key "${key}" is read-only and cannot be modified via the API.` },
          403,
        );
      }
      if (!WRITABLE_SETTINGS_KEYS.has(key)) {
        return c.json({ error: `Setting key "${key}" is not a recognized writable setting.` }, 400);
      }
      const { value, is_public } = c.req.valid('json');
      const warnings: FieldError[] = [];
      if (key === 'theme') {
        const theme = themeSchema.safeParse(value);
        if (!theme.success) return c.json({ error: 'Invalid theme' }, 400);
        // Below AA on a text pair throws 422; advised pairs come back as warnings.
        warnings.push(...themeContrast(theme.data, '/value'));
      }
      const refused = valueRefusal(key, value);
      if (refused) return c.json({ error: refused }, 400);
      if (key === 'two_factor_enabled' && value === true) await requireOwnProof(c);
      // Never write the mask back over the credential it stands for. A client
      // that reads settings and submits them again — the ordinary shape of a
      // settings form — would otherwise replace the password with `********`
      // and break mail silently. The cost is that this literal cannot be used
      // as a password, which is a better trade than a credential destroyed by
      // an unrelated edit.
      if (isSecretSettingKey(key) && value === MASKED_SECRET) {
        return c.json({ success: true, key, unchanged: true });
      }
      // JSON.stringify throws on circular references — return 400 with a
      // clear message instead of letting it become a generic 500. The result is
      // discarded: it exists to reject the value, not to be written.
      try {
        JSON.stringify(value);
      } catch {
        return c.json({ error: 'Value is not JSON-serializable' }, 400);
      }
      // `toJsonb`, not the serialized string. Bound as a plain string this
      // column stored the JSON TEXT rather than the JSON value — a bulk update
      // of `language: 'en'` landed as `"\"en\""`, one wrapping too many, while
      // the rows written at bootstrap were correct. See lib/jsonb.ts.
      const serialized = await storedValue(key, value);

      await db
        .insertInto('zv_settings')
        .values({
          key,
          value: serialized,
          is_public: is_public ?? false,
          updated_at: new Date(),
        })
        // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
        .onConflict((oc: any) =>
          oc.column('key').doUpdateSet({
            value: serialized,
            ...(is_public !== undefined ? { is_public } : {}),
            updated_at: new Date(),
          }),
        )
        .execute();
      await applyWritten(db, [key]);

      // The key, never the value.
      //
      // This file held no audit call at all, and the writable set includes
      // `registration_enabled` — the flag deciding whether anyone on the
      // internet may create an account — under a comment reading "Feature
      // toggles (non-security)". Turning that on left no trace anywhere.
      //
      // The value stays out: the same set carries `smtp_host` and its
      // neighbours, and the audit table is readable by anyone who can read the
      // audit table. What changed and who changed it is the answerable question;
      // the value is still in `zv_settings` for anyone entitled to read it.
      await auditLog(db, {
        type: 'settings.changed',
        tenantId: null,
        userId: (c.get('user') as { id?: string } | undefined)?.id,
        resourceId: key,
        resourceType: 'setting',
        metadata: { key, is_public: is_public ?? null },
      });

      return c.json({
        success: true,
        key,
        value: isSecretSettingKey(key) ? maskSecret(value) : value,
        ...(warnings.length > 0 ? { warnings } : {}),
      });
    },
  );

  // PATCH /bulk — Update multiple settings at once
  app.patch('/bulk', async (c) => {
    const body: unknown = await c.req.json();
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      return c.json({ error: 'Send an object of settings by key' }, 400);
    }
    // Security: validate all keys before writing any of them.
    for (const key of Object.keys(body)) {
      if (READONLY_SETTINGS_KEYS.has(key)) {
        return c.json(
          { error: `Setting key "${key}" is read-only and cannot be modified via the API.` },
          403,
        );
      }
      if (!WRITABLE_SETTINGS_KEYS.has(key)) {
        return c.json({ error: `Setting key "${key}" is not a recognized writable setting.` }, 400);
      }
    }
    const writes: [string, ReturnType<typeof toJsonb>][] = [];
    const warnings: FieldError[] = [];
    for (const [key, value] of Object.entries(body)) {
      // A secret read back as `********` and written straight through would
      // overwrite the real credential with the mask. The Studio's settings page
      // loads every value and submits the form, so this is the ordinary path,
      // not an edge case: without it, masking `smtp_pass` would break mail the
      // first time an operator edited an unrelated field.
      //
      // An operator who genuinely wants that literal as a password is asking
      // for something indistinguishable from the accident, so it is refused on
      // both write paths rather than left as a trap on one.
      if (isSecretSettingKey(key) && value === MASKED_SECRET) continue;
      if (key === 'theme') {
        const theme = themeSchema.safeParse(value);
        if (!theme.success) return c.json({ error: 'Invalid theme' }, 400);
        warnings.push(...themeContrast(theme.data, '/theme'));
      }
      const refused = valueRefusal(key, value);
      if (refused) return c.json({ error: refused }, 400);
      if (key === 'two_factor_enabled' && value === true) await requireOwnProof(c);

      try {
        JSON.stringify(value);
      } catch {
        return c.json({ error: `Value for key "${key}" is not JSON-serializable` }, 400);
      }
      writes.push([key, await storedValue(key, value)]);
    }
    // All or none: this route runs on the pool (082), with no request
    // transaction to roll a half-applied form back.
    await db.transaction().execute(async (trx) => {
      for (const [key, serialized] of writes) {
        await trx
          .insertInto('zv_settings')
          .values({ key, value: serialized, updated_at: new Date() })
          // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
          .onConflict((oc: any) =>
            oc.column('key').doUpdateSet({ value: serialized, updated_at: new Date() }),
          )
          .execute();
      }
    });
    await applyWritten(
      db,
      writes.map(([key]) => key),
    );
    await auditLog(db, {
      type: 'settings.changed',
      tenantId: null,
      userId: (c.get('user') as { id?: string } | undefined)?.id,
      resourceType: 'setting',
      metadata: { keys: Object.keys(body).sort(), bulk: true },
    });

    return c.json({
      success: true,
      updated: Object.keys(body),
      ...(warnings.length > 0 ? { warnings } : {}),
    });
  });

  return app;
}
