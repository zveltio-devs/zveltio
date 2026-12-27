/**
 * What a new password may be. Asked wherever one is SET (lib/auth.ts, the
 * before hook: sign-up, invitation, first administrator, change, reset), never
 * at sign-in: a password chosen before a rule still opens its account.
 *
 * Length and a list, no rule on which characters (NIST SP 800-63B). The list,
 * `common-passwords.txt`, is taken from SecLists (Common-Credentials, MIT,
 * © 2018 Daniel Miessler), lower-cased. The online lookup in known breaches is
 * the instance's choice (`breached_password_check`), off by default.
 */

import commonList from './common-passwords.txt' with { type: 'text' };

export const MIN_PASSWORD_LENGTH = 12;

export interface PasswordProblem {
  code:
    | 'PASSWORD_TOO_SHORT'
    | 'password_too_common'
    | 'password_too_personal'
    | 'password_breached';
  message: string;
}

let common: Set<string> | null = null;
const isCommon = (word: string): boolean => {
  common ??= new Set(commonList.split('\n').filter(Boolean));
  return common.has(word);
};

/** Characters that repeat or follow one another: `aaaaaaaaaaaa`, `abcdefghijkl`, `123456789012`. */
function isRun(text: string): boolean {
  if (new Set(text).size < 5) return true;
  let steps = 0;
  for (let i = 1; i < text.length; i++) {
    if (Math.abs(text.charCodeAt(i) - text.charCodeAt(i - 1)) <= 1) steps++;
  }
  return steps >= text.length - 2;
}

/** `abc1abc1abc1` is `abc1`; a text that repeats nothing is itself. */
function repeatedUnit(text: string): string {
  return text.slice(0, (text + text).indexOf(text, 1));
}

/** A common word dressed with a few digits or signs: `Password2026!`. */
function isDressedCommon(text: string): boolean {
  const word = text.replace(/^[^a-z]+|[^a-z]+$/g, '');
  return word.length >= 4 && text.length - word.length <= 6 && isCommon(word);
}

/** Too little left once what anyone knows of the account is taken out. */
function isPersonal(text: string, known: string[]): boolean {
  const parts = known
    .flatMap((k) => k.toLowerCase().split(/[^\p{L}\p{N}]+/u))
    .filter((p) => p.length >= 4)
    .sort((a, b) => b.length - a.length);
  let rest = text;
  for (const part of parts) rest = rest.replaceAll(part, '');
  return rest !== text && rest.length < 8;
}

/** Why `password` is refused, or null. `known`: the address, the name, the site's name. */
export function passwordProblem(password: string, known: string[] = []): PasswordProblem | null {
  if (password.length < MIN_PASSWORD_LENGTH) {
    return {
      code: 'PASSWORD_TOO_SHORT',
      message: `Password too short: use at least ${MIN_PASSWORD_LENGTH} characters.`,
    };
  }
  const text = password.toLowerCase();
  const unit = repeatedUnit(text);
  if (
    isCommon(text) ||
    isRun(text) ||
    (unit !== text && (unit.length < 8 || isCommon(unit))) ||
    isDressedCommon(text)
  ) {
    return {
      code: 'password_too_common',
      message:
        'This password is among the first ones tried. Choose another, such as a few unrelated words.',
    };
  }
  if (isPersonal(text, known)) {
    return {
      code: 'password_too_personal',
      message:
        'This password is mostly your name, your address or the name of this site. Choose another.',
    };
  }
  return null;
}

const RANGE_URL = 'https://api.pwnedpasswords.com/range/';
const LOOKUP_MS = 2000;

/**
 * Is `password` in the Have I Been Pwned list? Only the first five characters
 * of its SHA-1 leave the instance, and the answer is padded, so neither the
 * service nor the wire learns which one was asked. Unreachable: it lets the
 * password through and says so in the log, or an instance with no way out
 * could set none.
 */
export async function isBreachedPassword(
  password: string,
  fetchRange: (url: string, init: RequestInit) => Promise<Response> = fetch,
): Promise<boolean> {
  const hash = new Bun.CryptoHasher('sha1').update(password).digest('hex').toUpperCase();
  try {
    const res = await fetchRange(RANGE_URL + hash.slice(0, 5), {
      headers: { 'Add-Padding': 'true', 'User-Agent': 'Zveltio' },
      signal: AbortSignal.timeout(LOOKUP_MS),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    // A padding line carries the count 0.
    return (await res.text())
      .split('\n')
      .some((line) => line.startsWith(`${hash.slice(5)}:`) && !/:0+\s*$/.test(line));
  } catch (err) {
    console.warn(
      `[auth] breached-password lookup failed, the password was accepted without it: ${(err as Error).message}`,
    );
    return false;
  }
}

export const BREACHED: PasswordProblem = {
  code: 'password_breached',
  message: 'This password appears in a known data breach. Choose one you use nowhere else.',
};
