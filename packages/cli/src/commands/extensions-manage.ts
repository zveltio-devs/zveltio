/**
 * zveltio extensions enable|disable|update <name> [--url <engine-url>] [--totp <code>]
 *
 * Marketplace mutations as the signed-in user (`zveltio login`), each confirmed
 * with an authenticator code (ADR 0011).
 */
import { engineFetch, engineUrlOf, errorOf } from '../lib/engine-session.js';

type Verb = 'enable' | 'disable' | 'update';

/** What an enable's answer says the extension may use, and what it asks for beyond that. */
export function consentOf(body: unknown): { granted: string[]; asked: string[]; egress: string[] } {
  const b = body as { granted_capabilities?: string[]; pending_capabilities?: string[] };
  const pending = b.pending_capabilities ?? [];
  return {
    granted: b.granted_capabilities ?? [],
    asked: pending.filter((c) => !c.startsWith('egress:')),
    egress: pending.filter((c) => c.startsWith('egress:')),
  };
}

export const waiting = (caps: string[]): string =>
  `Waits for your approval in Studio, Marketplace: ${caps.join(', ')}.`;

export async function extensionMutationCommand(
  verb: Verb,
  name: string,
  opts: { url?: string; totp?: string },
) {
  const url = engineUrlOf(opts.url);
  let body: Record<string, unknown>;
  try {
    const res = await engineFetch(
      { url, totp: opts.totp },
      `/api/marketplace/${encodeURIComponent(name)}/${verb}`,
      { method: 'POST' },
      `extension.${verb}:${name}`,
    );
    if (!res.ok) throw new Error(await errorOf(res));
    body = (await res.json()) as Record<string, unknown>;
  } catch (e) {
    console.error(`❌ ${verb} ${name} failed: ${(e as Error).message}`);
    process.exit(1);
  }

  if (verb === 'disable') {
    console.log(`${name} disabled.`);
  } else if (verb === 'enable') {
    console.log(
      body.hot_loaded ? `${name} is now active.` : `${name} will be active after restart.`,
    );
    const { granted, asked, egress } = consentOf(body);
    if (granted.length > 0) console.log(`It may use: ${granted.join(', ')}.`);
    if (asked.length + egress.length > 0) console.log(waiting([...asked, ...egress]));
  } else if (!body.updated) {
    console.log(`${name} is already at ${body.version}.`);
  } else {
    console.log(`${name} updated ${body.from ?? '?'} → ${body.version}.`);
  }
}
