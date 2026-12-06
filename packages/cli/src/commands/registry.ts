/**
 * zveltio registry login|logout          [--registry-url <url>]
 * zveltio registry token create --scope download|publish [--expires <days|date>] [--name <n>]
 *
 * Registry account tokens by device flow (DR-15b, ADR 0069 decision 4): the CLI
 * starts a request, the person approves it on the registry's /cli page signed in
 * to their account, and the CLI's poll receives the token. `login` keeps a
 * `publish` token in credentials.json under the registry's origin, which
 * `extension publish` uses when no --token / ZVELTIO_REGISTRY_TOKEN is given;
 * `token create` prints a token once (a `download` one is an engine's
 * ZVELTIO_REGISTRY_DOWNLOAD_TOKEN). No stored token can mint another: every
 * mint is approved in the browser.
 */
import { hostname } from 'node:os';
import {
  credentialsPath,
  errorOf,
  forgetSession,
  openBrowser,
  originOf,
  saveSession,
  sessionFor,
} from '../lib/engine-session.js';

export const registryUrlOf = (url?: string): string =>
  url || process.env.ZVELTIO_REGISTRY_URL || 'https://registry.zveltio.com';

/** The token `zveltio registry login` kept for this registry, or null. */
export function registryTokenFor(url: string): string | null {
  try {
    return sessionFor(url);
  } catch {
    return null; // a registry URL a token is never kept for (http:// off this machine)
  }
}

const DAY = 86_400_000;

/** `--expires`: a number of days, or a date; an ISO timestamp for the registry. */
export function parseExpires(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const days = /^(\d+)d?$/.exec(value.trim());
  const at = days ? Date.now() + Number(days[1]) * DAY : Date.parse(value);
  if (!Number.isFinite(at))
    throw new Error(`--expires takes a number of days or a date, not "${value}".`);
  return new Date(at).toISOString();
}

export interface MintedToken {
  token: string;
  scope: 'publish' | 'download';
  name: string;
  expiresAt: string | null;
}

/** Run the device flow for one token; resolves when the person approved it. */
export async function deviceToken(
  url: string,
  request: { scope: 'publish' | 'download'; name: string; expiresAt?: string },
): Promise<MintedToken> {
  const origin = originOf(url);
  const post = (path: string, body: unknown) =>
    fetch(`${origin}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  const res = await post('/api/v1/cli/device', request);
  if (!res.ok) throw new Error(await errorOf(res));
  const started = (await res.json()) as {
    device_code: string;
    user_code: string;
    expires_in: number;
    interval: number;
  };
  // The link goes to a browser opener: built on the registry's own origin from a
  // checked code, whatever the response says.
  if (!/^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/.test(started.user_code)) {
    throw new Error(`${origin} answered with a malformed request.`);
  }
  const link = new URL('/cli', origin);
  link.searchParams.set('code', started.user_code);
  // stderr: stdout carries only what a command returns (`token create` prints the token alone).
  console.error(
    `\n  Approve this ${request.scope} token in your browser. Code: ${started.user_code}`,
  );
  console.error(`  ${link.href}\n`);
  openBrowser(link.href);

  let interval = started.interval;
  const deadline = Date.now() + started.expires_in * 1000;
  while (Date.now() < deadline) {
    await Bun.sleep(interval * 1000);
    const p = await post('/api/v1/cli/token', { device_code: started.device_code }).catch(
      () => null,
    );
    if (!p) continue; // a dropped poll is retried until the request expires
    const body = (await p.json().catch(() => ({}))) as Partial<MintedToken> & {
      error?: string;
      error_description?: string;
      interval?: number;
    };
    if (p.ok && body.token) return body as MintedToken;
    if (body.error === 'authorization_pending') continue;
    if (body.error === 'slow_down') {
      interval = body.interval ?? interval + 5;
      continue;
    }
    if (body.error === 'access_denied')
      throw new Error(body.error_description ?? 'The request was denied.');
    if (body.error === 'expired_token') throw new Error('The request has expired.');
    throw new Error(body.error ?? `HTTP ${p.status}`);
  }
  throw new Error('The request has expired.');
}

/** Revoke `token` on the registry; false when the registry did not confirm. */
async function revokeOn(url: string, token: string): Promise<boolean> {
  const res = await fetch(`${originOf(url)}/api/v1/tokens/current`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
  }).catch(() => null);
  return (
    res?.ok === true &&
    ((await res.json().catch(() => ({}))) as { revoked?: boolean }).revoked === true
  );
}

const fail = (e: unknown): never => {
  console.error(`❌ ${(e as Error).message}`);
  process.exit(1);
};

export async function registryLoginCommand(opts: {
  registryUrl?: string;
  expires?: string;
  name?: string;
}) {
  const url = registryUrlOf(opts.registryUrl);
  let minted: MintedToken;
  try {
    // A login token on disk expires: one year unless --expires says otherwise.
    const expiresAt = parseExpires(opts.expires) ?? new Date(Date.now() + 365 * DAY).toISOString();
    const previous = registryTokenFor(url);
    minted = await deviceToken(url, {
      scope: 'publish',
      name: opts.name ?? `zveltio CLI on ${hostname()}`,
      expiresAt,
    });
    // Only once the new one exists: a cancelled login keeps the old token.
    if (previous && !(await revokeOn(url, previous))) {
      console.error('⚠️  The previous token was not confirmed revoked; revoke it in the dashboard.');
    }
    saveSession(url, minted.token);
  } catch (e) {
    return fail(e);
  }
  console.log(
    `✅ Signed in to ${originOf(url)} (publish token kept in ${credentialsPath()}, expires ${minted.expiresAt ?? 'never'}).`,
  );
}

export async function registryLogoutCommand(opts: { registryUrl?: string }) {
  const url = registryUrlOf(opts.registryUrl);
  const token = registryTokenFor(url);
  if (!token) {
    console.log(`Not signed in to ${url}.`);
    return;
  }
  const revoked = await revokeOn(url, token);
  try {
    forgetSession(url);
  } catch (e) {
    return fail(e);
  }
  if (!revoked) {
    console.error(
      `⚠️  Forgot the local token, but ${originOf(url)} did not confirm revoking it. Revoke it in the dashboard.`,
    );
    process.exit(1);
  }
  console.log(`Signed out of ${originOf(url)}; the token is revoked.`);
}

export async function registryTokenCreateCommand(opts: {
  scope: string;
  registryUrl?: string;
  expires?: string;
  name?: string;
}) {
  if (opts.scope !== 'download' && opts.scope !== 'publish') {
    return fail(new Error('--scope is download or publish.'));
  }
  const scope = opts.scope;
  let minted: MintedToken;
  try {
    minted = await deviceToken(registryUrlOf(opts.registryUrl), {
      scope,
      name: opts.name ?? `${scope} token (zveltio CLI on ${hostname()})`,
      expiresAt: parseExpires(opts.expires),
    });
  } catch (e) {
    return fail(e);
  }
  console.error(
    `✅ ${scope} token "${minted.name}", expires ${minted.expiresAt ?? 'never'}. Shown once:\n`,
  );
  console.log(minted.token);
  console.error(
    `\n  ${scope === 'download' ? 'Set it on the engine as ZVELTIO_REGISTRY_DOWNLOAD_TOKEN.' : 'Set it as ZVELTIO_REGISTRY_TOKEN (CI) or pass it with --token.'}`,
  );
}
