import { engineFetch, engineUrlOf, sessionFor } from '../lib/engine-session.js';

// ── ANSI helpers ─────────────────────────────────────────────────────────────
const c = {
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  red: (s: string) => `\x1b[31m${s}\x1b[0m`,
  yellow: (s: string) => `\x1b[33m${s}\x1b[0m`,
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
};

interface Check {
  ok: boolean;
  critical: boolean;
  durationMs: number;
  error?: string;
}
interface Deep {
  status: 'ok' | 'degraded' | 'unhealthy';
  version: string;
  checks: Record<string, Check>;
}

/**
 * `GET /api/health/deep` as the `zveltio login` session. The engine tells the
 * version and the subsystems to an instance administrator only: `null` when
 * there is no session, or it is not one's.
 */
async function deepHealth(url: string): Promise<Deep | null> {
  try {
    if (!sessionFor(url)) return null;
    const res = await engineFetch({ url }, '/api/health/deep', {
      signal: AbortSignal.timeout(30_000),
    });
    // 503 carries the same body: a check failed.
    return res.ok || res.status === 503 ? ((await res.json()) as Deep) : null;
  } catch {
    return null;
  }
}

/** `zveltio status`: exits 1 when the engine is unreachable or anything it needs is down. */
export async function statusCommand(opts: { url?: string; json?: boolean }) {
  const url = engineUrlOf(opts.url);
  let status: string;
  try {
    const res = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(8000) });
    const body = (await res.json().catch(() => null)) as { status?: string } | null;
    // The engine answers 503 with its status when the database is down.
    if (!body?.status) throw new Error(`HTTP ${res.status}, not a Zveltio engine's answer`);
    status = body.status;
  } catch (err) {
    const message = (err as Error).message;
    if (opts.json) console.log(JSON.stringify({ status: 'unreachable', message }));
    else console.error(`${c.red(`Cannot reach an engine at ${url}`)}\n${c.dim(`  ${message}`)}`);
    process.exit(1);
  }

  const deep = await deepHealth(url);
  const overall = deep?.status ?? status;
  if (opts.json) {
    console.log(
      JSON.stringify({ status: overall, version: deep?.version, checks: deep?.checks }, null, 2),
    );
  } else {
    console.log(`\n${c.bold('Zveltio Status')}\n`);
    console.log(`  Engine:   ${c.dim(url)}`);
    console.log(
      `  Status:   ${overall === 'ok' ? c.green('HEALTHY') : c.red(overall.toUpperCase())}`,
    );
    if (deep) {
      console.log(`  Version:  ${deep.version}\n`);
      for (const [name, check] of Object.entries(deep.checks)) {
        const verdict = check.ok
          ? c.green('OK  ')
          : check.critical
            ? c.red('FAIL')
            : c.yellow('DOWN');
        console.log(
          `  ${verdict} ${name} ${c.dim(`(${check.durationMs}ms)${check.error ? ` ${check.error}` : ''}`)}`,
        );
      }
    } else {
      console.log(
        c.dim(
          `\n  The version and each subsystem need an instance administrator: zveltio login --url ${url}`,
        ),
      );
    }
    console.log('');
  }
  if (status !== 'ok' || deep?.status === 'unhealthy') process.exit(1);
}
