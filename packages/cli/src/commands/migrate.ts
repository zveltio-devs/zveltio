import { Command } from 'commander';
import { loadEngineMigrationModules } from '../lib/engine-modules.js';
import { engineConfigFetch, engineUrlOf, errorOf } from '../lib/engine-session.js';

export const migrateCommand = new Command('migrate')
  .description('Run pending database migrations')
  .option('--url <url>', 'Engine URL (env: ENGINE_URL, or ZVELTIO_URL)')
  .option('--database-url <url>', 'Direct database URL (skip engine)')
  .option('--totp <code>', 'Authenticator code, when the engine asks for one')
  .option('--dry-run', 'Show pending migrations without applying')
  .action(async (opts) => {
    console.log('\n🗄️  Database Migrations\n');

    const databaseUrl = opts.databaseUrl || process.env.DATABASE_URL;

    if (databaseUrl) {
      await runMigrationsDirectly(opts, databaseUrl);
    } else {
      await runMigrationsViaAPI(opts);
    }
  });

// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
async function runMigrationsDirectly(opts: any, databaseUrl: string): Promise<void> {
  try {
    process.env.DATABASE_URL = databaseUrl;

    const { db: dbModule, migrations } = await loadEngineMigrationModules();
    const { initDatabase } = dbModule;
    const { runMigrations, getAppliedMigrations, pendingMigrations } = migrations;

    const db = await initDatabase();

    if (opts.dryRun) {
      const applied = await getAppliedMigrations(db);
      // Pending is what this build ships and the database has not applied —
      // which can sit below the last applied version, so print the files.
      const { lastApplied, pending } = await pendingMigrations(db);
      console.log(`   Applied migrations: ${applied.length}`);
      console.log(`   Last applied version: ${lastApplied}`);
      console.log(`   Pending migrations: ${pending.length}`);
      for (const m of pending) console.log(`     - ${m.filename}`);
      console.log('\n   (dry run — no changes made)\n');
      await db.destroy?.();
      return;
    }

    const applied = await runMigrations(db);
    console.log(`\n✅ ${applied.length} migration(s) applied; nothing pending.\n`);
    await db.destroy?.();
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  } catch (err: any) {
    console.error(`\n❌ Migration failed: ${err.message}\n`);
    process.exit(1);
  }
}

/** `POST /api/admin/migrate` as the `zveltio login` session of an instance administrator. */
async function runMigrationsViaAPI(opts: {
  url?: string;
  totp?: string;
  dryRun?: boolean;
}): Promise<void> {
  const url = engineUrlOf(opts.url);
  try {
    if (opts.dryRun) throw new Error('--dry-run reads the database itself.');
    const res = await engineConfigFetch({ url, totp: opts.totp }, '/api/admin/migrate', {
      method: 'POST',
    });
    if (!res.ok) throw new Error(await errorOf(res));
    const data = (await res.json()) as { applied: number; schema_version: number };
    console.log(
      `✅ ${data.applied} migration(s) applied. Schema version: ${data.schema_version}\n`,
    );
  } catch (err) {
    const why =
      err instanceof TypeError ? `Cannot reach the engine at ${url}` : (err as Error).message;
    console.error(`\n❌ ${why}`);
    console.error('   To migrate without a running engine, give the database itself:');
    console.error('     zveltio migrate --database-url postgresql://...   (env: DATABASE_URL)\n');
    process.exit(1);
  }
}
