/**
 * Every mail the engine writes to a person about their account: one place for the
 * wording (`lib/account-mail-texts.ts`, or what an administrator put in its place,
 * the `account_mail_texts` setting), the language and the layout.
 *
 * A replacement is plain text with named placeholders. The values are escaped and
 * the HTML is drawn here, so neither an administrator's wording nor a person's own
 * address can put markup in a mail sent from the instance's domain. A person's name
 * is in none of them (owner 2026-12-23): a name may be a link or a phishing sentence.
 */

import { sql } from 'kysely';
import {
  ACCOUNT_MAIL_TEXTS,
  type AccountMail,
  FACTOR_CHANGES,
  MAIL_LANGUAGES,
  type MailedFactorChange,
  type MailLanguage,
  type MailText,
} from './account-mail-texts.js';
import { authPool } from './auth.js';
import { isEmailConfigured, sendEmail } from './email.js';
import { siteIdentity } from './site-identity.js';

export const ACCOUNT_MAIL_KEY = 'account_mail_texts';

/** What each mail can say, and what it is no use without. `{site}` and `{email}` go everywhere. */
const VALUES: Record<AccountMail, { needs: readonly string[]; may?: readonly string[] }> = {
  reset_password: { needs: ['link'] },
  verify_email: { needs: ['link'] },
  sign_in_link: { needs: ['link'] },
  sign_in_code: { needs: ['code'] },
  invitation: { needs: ['link'] },
  factor_changed: { needs: ['change'] },
  account_blocked: { needs: [] },
  account_blocked_until: { needs: ['until'] },
  account_unblocked: { needs: [] },
  new_browser: { needs: ['browser', 'address', 'time'] },
};
const EVERYWHERE = ['site', 'email'] as const;

const isMail = (id: string): id is AccountMail => Object.hasOwn(ACCOUNT_MAIL_TEXTS, id);
const isLanguage = (l: string): l is MailLanguage =>
  (MAIL_LANGUAGES as readonly string[]).includes(l);

/** The language of `tag` (`ro_RO`, `ro-RO`, `ro`) among those the mails are written in, or null. */
export function mailLanguage(tag: unknown): MailLanguage | null {
  if (typeof tag !== 'string') return null;
  const base = tag.trim().toLowerCase().split(/[-_]/)[0] ?? '';
  return isLanguage(base) ? base : null;
}

type Replacements = Partial<Record<AccountMail, Partial<Record<MailLanguage, MailText>>>>;

const placeholders = (text: string): string[] =>
  [...text.matchAll(/\{([^{}]*)\}/g)].map((m) => m[1] ?? '');

function textProblem(id: AccountMail, text: unknown): string | null {
  const { subject, body } = (text ?? {}) as Partial<Record<keyof MailText, unknown>>;
  if (typeof subject !== 'string' || !subject.trim() || subject.length > 200) {
    return 'needs a subject of 1 to 200 characters';
  }
  if (/[\r\n]/.test(subject)) return 'has a subject on more than one line';
  if (typeof body !== 'string' || !body.trim() || body.length > 5000) {
    return 'needs a text of 1 to 5000 characters';
  }
  const known = [...EVERYWHERE, ...VALUES[id].needs, ...(VALUES[id].may ?? [])];
  const unknown = placeholders(`${subject}${body}`).find((p) => !known.includes(p));
  if (unknown !== undefined) return `has an unknown placeholder {${unknown}}`;
  // Subjects are shown on a locked phone and logged on the way: no link or code there.
  const inSubject = placeholders(subject).find((p) => p === 'link' || p === 'code');
  if (inSubject) return `has {${inSubject}} in the subject; it belongs in the text`;
  const missing = VALUES[id].needs.find((p) => !placeholders(body).includes(p));
  return missing ? `is missing {${missing}}` : null;
}

/** Why `value` cannot be stored under `account_mail_texts`, or null. Null puts every default back. */
export function accountMailProblem(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) {
    return `Setting "${ACCOUNT_MAIL_KEY}" must be an object of mails, each by language.`;
  }
  for (const [id, byLanguage] of Object.entries(value)) {
    if (!isMail(id)) return `Setting "${ACCOUNT_MAIL_KEY}": there is no mail "${id}".`;
    if (typeof byLanguage !== 'object' || byLanguage === null || Array.isArray(byLanguage)) {
      return `Setting "${ACCOUNT_MAIL_KEY}": "${id}" must be an object of texts by language.`;
    }
    for (const [language, text] of Object.entries(byLanguage)) {
      if (!isLanguage(language)) {
        return `Setting "${ACCOUNT_MAIL_KEY}": "${id}" has an unknown language "${language}". Known: ${MAIL_LANGUAGES.join(', ')}.`;
      }
      const problem = textProblem(id, text);
      if (problem) return `Setting "${ACCOUNT_MAIL_KEY}": "${id}" in "${language}" ${problem}.`;
    }
  }
  return null;
}

/** For the form in Settings: each mail, its own words and what may be put in it. */
export const accountMailCatalogue = () =>
  (Object.keys(ACCOUNT_MAIL_TEXTS) as AccountMail[]).map((id) => ({
    id,
    texts: ACCOUNT_MAIL_TEXTS[id],
    placeholders: [...VALUES[id].needs, ...(VALUES[id].may ?? []), ...EVERYWHERE],
    required: VALUES[id].needs,
  }));

/** One pass, so a value that holds `{link}` itself stays as it is. */
const fill = (text: string, value: (name: string) => string | undefined): string =>
  text.replace(/\{([^{}]*)\}/g, (whole, name: string) => value(name) ?? whole);

/** The mail as sent: the same words as text, and as HTML with the values escaped. */
export function renderAccountMail(
  { subject, body }: MailText,
  values: Record<string, string>,
): { subject: string; text: string; html: string } {
  const escaped = fill(Bun.escapeHTML(body), (name) => {
    const value = values[name];
    if (value === undefined) return undefined;
    const safe = Bun.escapeHTML(value);
    return name === 'link' ? `<a href="${safe}">${safe}</a>` : safe;
  });
  return {
    subject: fill(subject, (name) => values[name]).replace(/\s+/g, ' '),
    text: fill(body, (name) => values[name]),
    html: escaped
      .split(/\n{2,}/)
      .map((p) => `<p>${p.replaceAll('\n', '<br>')}</p>`)
      .join('\n'),
  };
}

type Value = string | Date | Record<MailLanguage, string>;

/** What a mail to `to` depends on. Outside any request: a mail outlives the one that asked for it. */
async function context(to: string) {
  const db = authPool();
  const [settings, account, site] = await Promise.all([
    db
      .selectFrom('zv_settings')
      .select(['key', 'value'])
      .where('key', 'in', [ACCOUNT_MAIL_KEY, 'language', 'timezone'])
      .execute(),
    db
      .selectFrom('user')
      .select('language')
      .where(sql<boolean>`lower(email) = lower(${to})`)
      .execute(),
    siteIdentity(db),
  ]);
  return { settings, own: account[0]?.language ?? null, site: site.name };
}

/**
 * Write to `to`, in `language`, else the account's own, else the instance's, else
 * English. A date is written in that language and the instance's time zone.
 */
export async function sendAccountMail(
  id: AccountMail,
  to: string,
  values: Record<string, Value> = {},
  language?: string | null,
): Promise<void> {
  const { settings, own, site } = await context(to).catch((err: Error) => {
    // The link matters more than the wording: it goes out in the engine's own words.
    console.warn(`[auth] mail "${id}" sent without its settings:`, err.message);
    return { settings: [], own: null, site: 'Zveltio' };
  });
  const setting = (key: string): unknown =>
    settings.find((r: { key: string; value: unknown }) => r.key === key)?.value;
  const spoken =
    mailLanguage(language) ?? mailLanguage(own) ?? mailLanguage(setting('language')) ?? 'en';
  const timeZone = setting('timezone');
  const written = (value: Value): string => {
    if (typeof value === 'string') return value;
    if (!(value instanceof Date)) return value[spoken];
    return new Intl.DateTimeFormat(spoken, {
      dateStyle: 'long',
      timeStyle: 'long',
      timeZone: typeof timeZone === 'string' && timeZone ? timeZone : 'UTC',
    }).format(value);
  };
  const replaced = (setting(ACCOUNT_MAIL_KEY) ?? {}) as Replacements;
  const filled = Object.fromEntries(Object.entries(values).map(([k, v]) => [k, written(v)]));
  await sendEmail({
    to,
    ...renderAccountMail(replaced[id]?.[spoken] ?? ACCOUNT_MAIL_TEXTS[id][spoken], {
      site,
      email: to,
      ...filled,
    }),
  });
}

/**
 * For the mails only an existing account gets: a caller who waited for the mail
 * server, or saw it fail, would know the address has one. None without a server.
 */
export function mailInBackground(
  id: AccountMail,
  to: string,
  values: Record<string, Value> = {},
): void {
  if (!isEmailConfigured()) return;
  sendAccountMail(id, to, values).catch((err: Error) =>
    console.error(`[auth] mail "${id}" not sent:`, err.message),
  );
}

/** Tell the account its sign-in factors changed, where a mail server is configured. */
export const mailFactorChange = (to: string, change: MailedFactorChange): void =>
  mailInBackground('factor_changed', to, { change: FACTOR_CHANGES[change] });
