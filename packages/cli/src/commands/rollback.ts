import { Command } from 'commander';
import { loadEngineMigrationModules } from '../lib/engine-modules.js';

/** `parseInt` read the release `1.0.0-beta.150` as schema version 1. */
const wholeNumber = (text: string): number => (/^\d+$/.test(text) ? Number(text) : Number.NaN);

/** The version left on top once `steps` migrations are undone: the numbers have gaps. */
export function targetAfterSteps(applied: number[], steps: number): number {
  return [...applied].sort((a, b) => b - a)[steps] ?? 0;
}

export const rollbackCommand = new Command('rollback')
  .description('Rollback database migrations to a specific version')
  .option('--to <version>', 'Schema version to go back to: the number of a migration')
  .option('--steps <n>', 'Number of migrations to rollback', '1')
  .option('--database-url <url>', 'Direct database URL')
  .option('--force', 'Skip confirmation prompt')
  .action(async (opts) => {
    console.log('\n⏪ Zveltio Rollback\n');

    const to = opts.to === undefined ? null : wholeNumber(opts.to);
    if (Number.isNaN(to)) {
      console.error(
        '❌ --to takes a schema version, the number of a migration (e.g. 150), not a release',
      );
      process.exit(1);
    }
    const steps = wholeNumber(opts.steps);
    if (!(steps >= 1)) {
      console.error('❌ --steps must be a positive integer');
      process.exit(1);
    }

    const databaseUrl = opts.databaseUrl || process.env.DATABASE_URL;
    if (!databaseUrl) {
      console.error('❌ DATABASE_URL required. Use --database-url or set the env var.');
      process.exit(1);
    }

    process.env.DATABASE_URL = databaseUrl;

    let engine: Awaited<ReturnType<typeof loadEngineMigrationModules>>;
    try {
      engine = await loadEngineMigrationModules();
    } catch (err) {
      console.error(`\n❌ ${(err as Error).message}\n`);
      process.exit(1);
    }
    const { initDatabase } = engine.db;
    const { getAppliedMigrations, rollbackMigration } = engine.migrations;

    let targetVersion: number;
    if (to !== null) {
      targetVersion = to;
    } else {
      const db = await initDatabase();
      const applied = await getAppliedMigrations(db);
      await db.destroy?.();
      targetVersion = targetAfterSteps(
        applied.map((m) => Number(m.version)),
        steps,
      );
    }

    console.log(`   Rolling back to schema version: ${targetVersion}`);

    // Confirmation unless --force
    if (!opts.force) {
      const readline = await import('readline');
      const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
      });

      const answer = await new Promise<string>((resolve) => {
        rl.question(`\n⚠️  This will rollback schema changes. Type "yes" to continue: `, resolve);
      });
      rl.close();

      if (answer.trim().toLowerCase() !== 'yes') {
        console.log('\n   Rollback cancelled.\n');
        process.exit(0);
      }
    }

    try {
      const db = await initDatabase();
      const result = await rollbackMigration(db, targetVersion);
      await db.destroy?.();

      if (!result.success) {
        console.error(`\n❌ Rollback failed: ${result.error}\n`);
        process.exit(1);
      }

      console.log(`\n✅ Rolled back to schema version ${targetVersion}.\n`);
      // Restarting this same build re-applies what was just rolled back.
      console.log('   ⚠️  Before restarting, install the engine build that matches this');
      console.log('   schema version, or set MIGRATIONS_AUTO=false — restarting this build');
      console.log('   re-applies the rolled-back migrations.\n');
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    } catch (err: any) {
      console.error(`\n❌ Rollback error: ${err.message}\n`);
      process.exit(1);
    }
  });
