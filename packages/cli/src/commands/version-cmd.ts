import { Command } from 'commander';
import pkg from '../../package.json' with { type: 'json' };
import { engineFetch, engineUrlOf } from '../lib/engine-session.js';

interface EngineVersion {
  engine: string;
  runtime: string;
  platform: string;
  schema: { current: number; maximum: number; pending: number; upToDate: boolean };
}
interface UpdateCheck {
  current: string;
  latest: string | null;
  has_update: boolean;
  release_url?: string;
}

/**
 * `zveltio version`: this CLI's version, and the engine's as the `zveltio login`
 * session (the engine tells its version to a signed-in user only).
 */
export async function versionAction(opts: { url?: string; json?: boolean }) {
  const url = engineUrlOf(opts.url);
  let engine: EngineVersion | null = null;
  let update: UpdateCheck | null = null;
  let error: string | undefined;
  try {
    const read = async <T>(path: string) => {
      const res = await engineFetch({ url }, path, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`${url} answered HTTP ${res.status}`);
      return (await res.json()) as T;
    };
    engine = await read<EngineVersion>('/api/health/version');
    update = await read<UpdateCheck>('/api/health/update-check').catch(() => null);
  } catch (e) {
    const { name, message } = e as Error;
    error =
      e instanceof TypeError || name === 'TimeoutError'
        ? `Cannot reach an engine at ${url}`
        : message;
  }

  if (opts.json) {
    console.log(JSON.stringify({ cli: pkg.version, engine, update, error }, null, 2));
    return;
  }
  console.log(`\n   CLI:       ${pkg.version}`);
  if (!engine) {
    console.log(`   Engine:    unknown. ${error}\n`);
    return;
  }
  const { schema } = engine;
  console.log(`   Engine:    ${engine.engine}`);
  console.log(`   Runtime:   ${engine.runtime}`);
  console.log(`   Platform:  ${engine.platform}`);
  console.log(
    `   Schema:    v${schema.current} / v${schema.maximum}, ` +
      (schema.upToDate
        ? 'up to date'
        : `${schema.pending} pending migration(s): run zveltio migrate`),
  );
  if (update?.has_update) {
    console.log(`\n   Update available: v${update.current} → v${update.latest}`);
    console.log(`      Run: zveltio update`);
    console.log(`      Notes: ${update.release_url}`);
  }
  console.log('');
}

export const versionCommand = new Command('version')
  .description('Show the version of this CLI and of the engine, and check for updates')
  .option('--url <url>', 'Engine URL (env: ENGINE_URL, or ZVELTIO_URL)')
  .option('--json', 'Output as JSON')
  .action(versionAction);
