#!/usr/bin/env bun
import { Command } from 'commander';
import { initCommand } from './commands/init.js';
import { devCommand } from './commands/dev.js';
import {
  functionsDeployCommand,
  functionsDevCommand,
  functionsDiffCommand,
  functionsInvokeCommand,
  functionsPullCommand,
} from './commands/functions.js';
import {
  localCodeCommand,
  localResetCommand,
  localStartCommand,
  localStopCommand,
} from './commands/local.js';
import { startCommand } from './commands/start.js';
import { deployCommand } from './commands/deploy.js';
import { migrateCommand } from './commands/migrate.js';
import { extensionCommand } from './commands/extension.js';
import { extensionValidateCommand } from './commands/extension-validate.js';
import { extensionPublishCommand } from './commands/extension-publish.js';
import { extensionDevCommand, extensionRunJobCommand } from './commands/extension-dev.js';
import { keysGenerateCommand, keysListCommand, keysExportCommand } from './commands/keys.js';
import { generateTypesCommand } from './commands/generate-types.js';
import { adoptPlanCommand, adoptSchemaCommand } from './commands/adopt.js';
import { adoptDataCommand, adoptSyncCommand } from './commands/adopt-data.js';
import { adoptFilesCommand } from './commands/adopt-files.js';
import { adoptUsersCommand } from './commands/adopt-users.js';
import {
  schemaApplyCommand,
  schemaDiffCommand,
  schemaPullCommand,
  schemaValidateCommand,
} from './commands/schema.js';
import { installCommand } from './commands/install.js';
import { createGodCommand } from './commands/create-god.js';
import { extensionsListCommand } from './commands/extensions-list.js';
import { extensionMutationCommand } from './commands/extensions-manage.js';
import { loginCommand, logoutCommand } from './commands/login.js';
import { rollbackCommand } from './commands/rollback.js';
import { rotateKeysCommand } from './commands/rotate-keys.js';
import { versionCommand } from './commands/version-cmd.js';
import { updateCommand } from './commands/update.js';
import { statusCommand } from './commands/status.js';
import { mcpCommand } from './commands/mcp.js';
import { tenantCreateCommand, tenantListCommand } from './commands/tenant.js';
// Inlined by `bun build` at publish time — always matches package.json,
// so `zveltio --version` never drifts (was hardcoded to a stale '2.0.0').
import pkg from '../package.json' with { type: 'json' };
import { translateCommand } from './commands/translate.js';

const program = new Command();

// commander 12 accepts undeclared positionals. `.command()` children inherit
// this; `addCommand()` ones do not — see `refuseExcessArguments` below.
program
  .name('zveltio')
  .allowExcessArguments(false)
  .description('The official Zveltio CLI')
  .version(pkg.version);

// ── zveltio init [dir] ────────────────────────────────────────────────────────
program
  .command('init [dir]')
  .description('Write a docker-compose.yml and an .env that start Zveltio')
  .option('-p, --port <port>', 'Port to publish the engine on', '3000')
  .option('--release <version>', 'Zveltio release to run', pkg.version)
  .action(initCommand);

// ── zveltio local ─────────────────────────────────────────────────────────────
const local = program
  .command('local')
  .description('An instance on this machine, in Docker, with your schema and seed');

const localOptions = (c: Command) =>
  c
    .option('-p, --port <port>', 'Port on this machine (default 3000, then the one it has)')
    .option('--release <version>', "Zveltio release to run (default: the CLI's own)")
    .option('--image <image>', 'Engine image to run instead of a release')
    .option('--schema <dir>', 'Schema files to apply (zveltio schema pull)', './schema')
    .option('--extensions <dir>', 'Your own extensions to run', './extensions')
    .option(
      '--functions <dir>',
      'Edge functions to deploy, with the values of <dir>/.env',
      './functions',
    )
    .option('--seed <dir>', 'Records to add: <collection>.json, or 10-<collection>.json', './seed');

localOptions(
  local
    .command('start', { isDefault: true })
    .description(
      'Start it, or bring it to what ./schema, ./extensions, ./functions and ./seed say now',
    ),
).action(localStartCommand);
local.command('stop').description('Stop it; its data stays').action(localStopCommand);
localOptions(local.command('reset').description('Delete its data and start over'))
  .option('--yes', 'Do not ask')
  .action(localResetCommand);
local
  .command('code')
  .description("The administrator's current authenticator code")
  .action(localCodeCommand);

// ── zveltio dev ───────────────────────────────────────────────────────────────
program
  .command('dev')
  .description('Run the engine from its source, reloading on every edit')
  .option('-p, --port <port>', 'Port to listen on (env: PORT; default 3000)')
  .action(devCommand);

// ── zveltio start ─────────────────────────────────────────────────────────────
program
  .command('start')
  .description('Start Zveltio in production mode (uses compiled binary if available)')
  .option('-p, --port <port>', 'Port to listen on (env: PORT; default 3000)')
  .option('--binary <path>', 'Path to compiled binary')
  .action(startCommand);

// ── zveltio deploy ────────────────────────────────────────────────────────────
program
  .command('deploy')
  .description('Build a Docker image and optionally push to a registry')
  .option('--tag <tag>', 'Docker image tag (env: DEPLOY_TAG; default latest)')
  .option('--registry <registry>', 'Container registry, e.g. ghcr.io/myorg (env: DOCKER_REGISTRY)')
  .option('--push', 'Push image after build (auto-enabled when --registry is set)')
  .option('--no-push', 'Build only, do not push')
  .option('--no-build', 'Skip build, push existing image')
  .option('--platform <platform>', 'Target platform', 'linux/amd64')
  .option('-f, --dockerfile <path>', 'Path to Dockerfile')
  .option('--context <path>', 'Docker build context', '.')
  .option('--env <file>', 'Env file to read build-args from', '.env')
  .action(deployCommand);

// ── zveltio migrate ───────────────────────────────────────────────────────────
program.addCommand(migrateCommand);

// ── zveltio rollback ──────────────────────────────────────────────────────────
program.addCommand(rollbackCommand);

// ── zveltio rotate-keys ───────────────────────────────────────────────────────
program.addCommand(rotateKeysCommand);

// ── zveltio status ────────────────────────────────────────────────────────────
program
  .command('status')
  .description('Show system status (DB, cache, uptime, version)')
  .option('--url <url>', 'Engine URL (env: ENGINE_URL, or ZVELTIO_URL)')
  .option('--json', 'Output as JSON')
  .action(statusCommand);

// ── zveltio mcp ───────────────────────────────────────────────────────────────
program
  .command('mcp')
  .description('Serve the engine to an AI agent over MCP (stdio), as the owner of ZVELTIO_API_KEY')
  .option('--url <url>', 'Engine URL (env: ENGINE_URL, or ZVELTIO_URL)')
  .option(
    '--schema <dir>',
    'Also let it read the schema and propose changes in <dir>, as the user of `zveltio login`',
  )
  .action(mcpCommand);

// ── zveltio version ───────────────────────────────────────────────────────────
program.addCommand(versionCommand);

// ── zveltio update ────────────────────────────────────────────────────────────
program.addCommand(updateCommand);

// ── zveltio create-god ────────────────────────────────────────────────────────
program
  .command('create-god')
  .description('Create the first super-admin (god) user interactively')
  .option('--url <url>', 'Engine URL (env: ENGINE_URL, or ZVELTIO_URL)')
  .option('--email <email>', 'Admin email (skip prompt)')
  .option('--name <name>', 'Admin name (skip prompt)')
  .option(
    '--recovery-token <token>',
    'RECOVERY_TOKEN the engine was started with — required to grant the god role (env: RECOVERY_TOKEN)',
  )
  .action(createGodCommand);

// ── zveltio generate ──────────────────────────────────────────────────────────
// Supports both:
//   zveltio generate types [collection]  (spec)
//   zveltio generate-types [collection]  (backwards compat)

const generate = program.command('generate').description('Code generation utilities');

generate
  .command('types [collection]')
  .description('Generate TypeScript types for collections (writes to ./types/zveltio.d.ts)')
  .option('-o, --output <path>', 'Output file path', './types/zveltio.d.ts')
  .option('--url <url>', 'Engine URL (env: ENGINE_URL, or ZVELTIO_URL)')
  .option('--from <dir>', 'Build from schema files (zveltio schema pull) instead of an engine')
  .action(generateTypesCommand);

// ── zveltio generate-types [collection] (backwards compat) ───────────────────
program
  .command('generate-types [collection]')
  .description('Generate TypeScript types for your collections')
  .option('-o, --output <path>', 'Output file path', './types/zveltio.d.ts')
  .option('--url <url>', 'Engine URL (env: ENGINE_URL, or ZVELTIO_URL)')
  .option('--from <dir>', 'Build from schema files (zveltio schema pull) instead of an engine')
  .action(generateTypesCommand);

// ── zveltio schema pull ───────────────────────────────────────────────────────
const schema = program
  .command('schema')
  .description('Schema as code: the live schema as reviewable JSON files');

schema
  .command('pull')
  .description('Write the live schema to ./schema (collections, roles)')
  .option('--dir <path>', 'Schema directory', './schema')
  .option('--url <url>', 'Engine URL (env: ENGINE_URL, or ZVELTIO_URL)')
  .action(schemaPullCommand);

schema
  .command('diff')
  .description('Print what apply would change to match ./schema; exits 1 on drift')
  .option('--dir <path>', 'Schema directory', './schema')
  .option('--url <url>', 'Engine URL (env: ENGINE_URL, or ZVELTIO_URL)')
  .option('--totp <code>', 'Authenticator code for the step-up (else asked)')
  .action(schemaDiffCommand);

schema
  .command('apply')
  .description('Make the instance match ./schema; shows the plan and asks first')
  .option('--dir <path>', 'Schema directory', './schema')
  .option('--url <url>', 'Engine URL (env: ENGINE_URL, or ZVELTIO_URL)')
  .option('--yes', 'Apply without asking')
  .option('--allow-destructive', 'Run drops and type changes that a migration in migrations/ names')
  .option('--totp <code>', 'Authenticator code for the step-up (else asked)')
  .action(schemaApplyCommand);

schema
  .command('validate [dir]')
  .description('Check ./schema offline (no engine): exits 1 on what plan/apply would refuse')
  .option('--dir <path>', 'Schema directory', './schema')
  .action(schemaValidateCommand);

// ── zveltio translate ─────────────────────────────────────────────────────────
program
  .command('translate <dir>')
  .description(
    'Draft the texts a language does not have yet; a text that is there is never touched',
  )
  .option('--locale <list>', 'Languages, such as ro,fr. Default: those <dir> has a file for')
  .option('--with <command>', 'Command that reads a request on its input and answers in JSON')
  .option('--json', 'Print the requests instead, for a person or a program to answer')
  .option('--from <file>', 'Answers to --json: { "ro": { "key": "text" } }')
  .option('--glossary <dir>', "Your own terms per language, over Zveltio's")
  .option('--read', 'You read the drafts of --locale: list them no more')
  .action(translateCommand);

// ── zveltio functions ─────────────────────────────────────────────────────────
const functions = program
  .command('functions')
  .description('Edge functions as files: ./functions/<name>.ts and its <name>.json');

const functionsOptions = (c: Command) =>
  c
    .option('--dir <path>', 'Directory of the functions', './functions')
    .option('--url <url>', 'Engine URL (env: ENGINE_URL, or ZVELTIO_URL)');
const TOTP = ['--totp <code>', 'Authenticator code for the step-up (else asked)'] as const;
const ENV_FILE = ['--env-file <path>', 'Values of the variables their .json names'] as const;

functionsOptions(functions.command('pull [names...]'))
  .description("Write the engine's functions to files")
  .option('--force', 'Write what was built over the file it was built from')
  .action(functionsPullCommand);

functionsOptions(functions.command('diff [names...]'))
  .description('Print what deploy would change; exits 1 when there is something')
  .action(functionsDiffCommand);

functionsOptions(functions.command('deploy [names...]'))
  .description('Make the engine run what the files say; shows the changes and asks first')
  .option(...ENV_FILE)
  .option('--prune', 'Delete the functions that have no file')
  .option('--yes', 'Deploy without asking')
  .option(...TOTP)
  .action(functionsDeployCommand);

functionsOptions(functions.command('dev'))
  .description('Deploy each file as it is saved, to an engine on this machine')
  .option(ENV_FILE[0], `${ENV_FILE[1]} (default: <dir>/.env)`)
  .option(...TOTP)
  .action(functionsDevCommand);

functionsOptions(functions.command('invoke <name>'))
  .description('Run a deployed function once; prints what it logged and answered')
  .option('--data <json>', 'The request body, or @file')
  .option(...TOTP)
  .action(functionsInvokeCommand);

// ── zveltio adopt ─────────────────────────────────────────────────────────────
const adopt = program
  .command('adopt')
  .description(
    'Adopt an existing PostgreSQL, MySQL/MariaDB, SQL Server or SQLite database into managed collections (BYOD)',
  );

adopt
  .command('plan')
  .description(
    'Read the source catalog; write ./adopt/plan.json and schema files (writes nothing to the source)',
  )
  .option(
    '--source <dsn>',
    'postgres://…, mysql://… (or mariadb://…), mssql://… (or sqlserver://…), sqlite:<path> or a file (env: ZVELTIO_ADOPT_SOURCE, preferred: argv shows in ps)',
  )
  .option(
    '--schema <name>',
    'PostgreSQL schema to read (default public); SQL Server schema (default dbo); MySQL: the database named in the URL',
  )
  .option('--out <dir>', 'Output directory', './adopt')
  .action(adoptPlanCommand);

adopt
  .command('schema')
  .description(
    'Apply ./adopt/schema; refuses while a changes_type column in plan.json is not accepted',
  )
  .option('--out <dir>', 'Directory written by adopt plan', './adopt')
  .option('--url <url>', 'Engine URL (env: ENGINE_URL, or ZVELTIO_URL)')
  .option('--yes', 'Apply without asking')
  .action(adoptSchemaCommand);

adopt
  .command('data')
  .description(
    'Copy the rows of the adopted tables through the bulk data API (re-runnable; needs developer/byod 2.2.0 for the key map)',
  )
  .option(
    '--source <dsn>',
    'postgres://…, mysql://… (or mariadb://…), mssql://… (or sqlserver://…) or sqlite:<path> (env: ZVELTIO_ADOPT_SOURCE)',
  )
  .option(
    '--schema <name>',
    'PostgreSQL schema to read (default public); SQL Server schema (default dbo); MySQL: the database named in the URL',
  )
  .option('--out <dir>', 'Directory written by adopt plan', './adopt')
  .option('--url <url>', 'Engine URL (env: ENGINE_URL, or ZVELTIO_URL)')
  .option(
    '--tenant <slug>',
    'Write into this tenant (x-tenant-slug), and read the users key map there. A per-table "tenant" in plan.json ({"column": …} or {"constant": …}) wins for that table; a mapping needs a `zveltio login` session to list the tenants',
  )
  .option('--batch <n>', 'Rows per bulk request (1-500)', '100')
  .action(adoptDataCommand);

adopt
  .command('sync')
  .description(
    'Copy what changed in the source since the last run (bucket hashes, no updated_at needed): new rows, changed rows, deleted rows; re-runnable, run it on a schedule until the day you move (needs developer/byod 2.2.0; run `adopt data` first)',
  )
  .option(
    '--source <dsn>',
    'postgres://…, mysql://… (or mariadb://…), mssql://… (or sqlserver://…) or sqlite:<path> (env: ZVELTIO_ADOPT_SOURCE)',
  )
  .option(
    '--schema <name>',
    'PostgreSQL schema to read (default public); SQL Server schema (default dbo); MySQL: the database named in the URL',
  )
  .option('--out <dir>', 'Directory written by adopt plan', './adopt')
  .option('--url <url>', 'Engine URL (env: ENGINE_URL, or ZVELTIO_URL)')
  .option(
    '--tenant <slug>',
    'Write into this tenant (x-tenant-slug); tables mapped to tenants are not synced yet',
  )
  .option('--batch <n>', 'Rows per bulk request (1-500)', '100')
  .action(adoptSyncCommand);

adopt
  .command('users')
  .description(
    'Copy Supabase auth.users / Directus directus_users with their password hashes through POST /api/users/import (re-runnable; PostgreSQL only; needs `zveltio login` as instance administrator, and developer/byod 2.1.0 for the key map)',
  )
  .option('--source <dsn>', 'postgres://… (env: ZVELTIO_ADOPT_SOURCE)')
  .option('--schema <name>', 'PostgreSQL schema to read (Directus users live there)', 'public')
  .option('--url <url>', 'Engine URL (env: ENGINE_URL, or ZVELTIO_URL)')
  .option(
    '--tenant <slug>',
    'Also add every user to this tenant as a plain member (the key map is read and written there; pass the same --tenant to adopt data)',
  )
  .option('--batch <n>', 'Users per request (1-100)', '100')
  .action(adoptUsersCommand);

adopt
  .command('files')
  .description(
    "Copy Supabase storage.objects / Directus directus_files, each as its owner's, in its folder, and public when its bucket was (re-runnable; PostgreSQL only; ZVELTIO_API_KEY of an instance administrator with rls_bypass; a file with no source owner is stored as the key's issuer; run `adopt users` first; needs `zveltio login` to list the tenants, and developer/byod 2.2.0 for the key map)",
  )
  .option('--source <dsn>', 'postgres://… (env: ZVELTIO_ADOPT_SOURCE)')
  .option('--schema <name>', 'PostgreSQL schema to read (Directus files live there)', 'public')
  .option(
    '--files <where>',
    'Where the bytes are: a directory (Supabase <bucket>/<name>, Directus filename_disk) or s3://bucket[/prefix] (credentials and endpoint from the S3_* / AWS_* environment)',
  )
  .option('--url <url>', 'Engine URL (env: ENGINE_URL, or ZVELTIO_URL)')
  .option(
    '--tenant <slug>',
    'Store the files in this tenant, and read the users key map there (pass the same --tenant to adopt users and adopt data)',
  )
  .option(
    '--visibility <who>',
    'Who sees a file in the library: personal (its owner) or tenant (everyone in the tenant)',
    'personal',
  )
  .action(adoptFilesCommand);

// ── zveltio install <name> ────────────────────────────────────────────────────
program
  .command('install <name>')
  .description('Install a Zveltio extension from marketplace or local path')
  .option('--path <path>', 'Install from local directory (offline)')
  .option('--url <url>', 'Engine URL (env: ENGINE_URL, or ZVELTIO_URL)')
  .option('--force', 'Overwrite existing extension (local install only)')
  .option(
    '--approve-forward-credentials',
    "Approve the caller-credential forwarding the extension's manifest declares",
  )
  .option(
    '--totp <code>',
    'Authenticator codes, one for each confirmation: 123456,654321 (asked for otherwise)',
  )
  .action((name, opts) => installCommand(name, opts));

// ── zveltio extensions ────────────────────────────────────────────────────────
const extensions = program.command('extensions').description('Manage Zveltio extensions');

extensions
  .command('list')
  .description('List all available and installed extensions')
  .option('--url <url>', 'Engine URL (env: ENGINE_URL, or ZVELTIO_URL)')
  .option('--category <category>', 'Filter by category')
  .option('--json', 'Output as JSON')
  .action((opts) => extensionsListCommand(opts));

extensions
  .command('install <name>')
  .description('Install an extension from the marketplace or local path')
  .option('--path <path>', 'Install from local directory (offline)')
  .option('--url <url>', 'Engine URL (env: ENGINE_URL, or ZVELTIO_URL)')
  .option('--force', 'Overwrite existing extension (local install only)')
  .option(
    '--approve-forward-credentials',
    "Approve the caller-credential forwarding the extension's manifest declares",
  )
  .option(
    '--totp <code>',
    'Authenticator codes, one for each confirmation: 123456,654321 (asked for otherwise)',
  )
  .action((name, opts) => installCommand(name, opts));

for (const [verb, description] of [
  ['enable', 'Enable an installed extension'],
  ['disable', 'Disable an active extension'],
  ['update', 'Update an installed extension to the version the registry serves'],
] as const) {
  extensions
    .command(`${verb} <name>`)
    .description(description)
    .option('--url <url>', 'Engine URL (env: ENGINE_URL, or ZVELTIO_URL)')
    .option(
      '--totp <code>',
      'Authenticator codes, one for each confirmation: 123456,654321 (asked for otherwise)',
    )
    .action((name: string, opts: { url?: string; totp?: string }) =>
      extensionMutationCommand(verb, name, opts),
    );
}

// ── zveltio tenant ────────────────────────────────────────────────────────────
const tenant = program
  .command('tenant')
  .description('Tenants and their tree, as a signed-in instance administrator (`zveltio login`)');

tenant
  .command('list')
  .description('List tenants; --tree indents each under its parent')
  .option('--url <url>', 'Engine URL (env: ENGINE_URL, or ZVELTIO_URL)')
  .option('--slug <slug>', 'Only the tenant with this slug (empty when there is none)')
  .option('--tree', 'Indent each tenant under its parent')
  .option('--json', 'Output as JSON')
  .action((opts) => tenantListCommand(opts));

tenant
  .command('create')
  .description('Create a tenant with its administrator (owner), optionally under a parent')
  .requiredOption('--slug <slug>', 'Tenant slug (a-z, 0-9, -)')
  .requiredOption('--name <name>', 'Display name')
  .requiredOption('--admin <email>', 'Email of the existing user who administers it')
  .option('--parent <id|slug>', 'Parent tenant; you must administer it (god excepted)')
  .option(
    '--read-scope <scope>',
    "The administrator's read reach: self, subtree, list (with --scope-list) or org (god only)",
  )
  .option('--scope-list <ids>', 'Comma-separated tenant ids, with --read-scope list')
  .option(
    '--write-scope <scope>',
    "The administrator's write reach on data: self or subtree (with --read-scope subtree or org)",
  )
  .option('--url <url>', 'Engine URL (env: ENGINE_URL, or ZVELTIO_URL)')
  .option(
    '--totp <code>',
    'Authenticator codes, one for each confirmation: 123456,654321 (asked for otherwise)',
  )
  .action((opts) => tenantCreateCommand(opts));

// ── zveltio login / logout ────────────────────────────────────────────────────
program
  .command('login')
  .description('Sign in to an engine as your user (password, then authenticator code)')
  .option('--url <url>', 'Engine URL (env: ENGINE_URL, or ZVELTIO_URL)')
  .option('--email <email>', 'Account email (asked for otherwise)')
  .option('--web', 'Approve the sign-in in the Console instead (passkey or TOTP)')
  .action((opts) => loginCommand(opts));

program
  .command('logout')
  .description('Sign out of an engine and forget the session')
  .option('--url <url>', 'Engine URL (env: ENGINE_URL, or ZVELTIO_URL)')
  .action((opts) => logoutCommand(opts));

// ── zveltio registry login / logout / token create (DR-15b) ───────────────────
const registry = program
  .command('registry')
  .description('Sign in to the extension registry and mint its tokens (approved in the browser)');

registry
  .command('login')
  .description(
    'Approve a publish token in the browser and keep it for `extension publish` (one year unless --expires)',
  )
  .option('--registry-url <url>', 'Registry base URL (env: ZVELTIO_REGISTRY_URL)')
  .option('--expires <when>', 'Days (e.g. 90) or a date')
  .option('--name <name>', 'Token label shown on the registry')
  .action(async (opts) => {
    const { registryLoginCommand } = await import('./commands/registry.js');
    await registryLoginCommand(opts);
  });

registry
  .command('logout')
  .description('Revoke the kept registry token and forget it')
  .option('--registry-url <url>', 'Registry base URL (env: ZVELTIO_REGISTRY_URL)')
  .action(async (opts) => {
    const { registryLogoutCommand } = await import('./commands/registry.js');
    await registryLogoutCommand(opts);
  });

registry
  .command('token')
  .description('Registry account tokens')
  .command('create')
  .description(
    'Approve a new token in the browser and print it once (download: an engine; publish: CI)',
  )
  .requiredOption('--scope <scope>', 'download or publish')
  .option('--expires <when>', 'Days (e.g. 90) or a date; a download token lives at most a year')
  .option('--name <name>', 'Token label shown on the registry')
  .option('--registry-url <url>', 'Registry base URL (env: ZVELTIO_REGISTRY_URL)')
  .action(async (opts) => {
    const { registryTokenCreateCommand } = await import('./commands/registry.js');
    await registryTokenCreateCommand(opts);
  });

// ── zveltio extension <subcommand> (legacy) ───────────────────────────────────
const ext = program
  .command('extension')
  .description('Manage Zveltio extensions (use "extensions" for new commands)');

ext
  .command('create <name>')
  .description('Scaffold a new extension: a declared collection, an action and a view/2 page')
  .option('--category <category>', 'Extension category', 'custom')
  .option(
    '--code-page',
    '[withdrawn] Extension UI is data only (ADR 0042); refuses with an explanation',
  )
  .action((name, opts) => extensionCommand('create', name, opts));

ext
  .command('build')
  .description('[deprecated] Alias for `extension pack` — produces the v2 engine bundle')
  .option('--dir <dir>', 'Extension root directory (defaults to cwd)')
  .action((opts) => extensionCommand('build', '', opts));

ext
  .command('dev')
  .description('Watch engine/ + studio/, hot-reload the running engine on changes (S4-03)')
  .option('--dir <dir>', 'Extension root directory (defaults to cwd)')
  .option('--url <url>', 'Engine URL (env: ENGINE_URL, or ZVELTIO_URL)')
  .option('--name <name>', 'Extension name (default: read from manifest.json)')
  .option('--no-studio', 'Skip the Studio dev process (engine watch only)')
  .action((opts) => extensionDevCommand(opts));

ext
  .command('run-job <job>')
  .description('Run a scheduled job now, as its clock would (a development engine only)')
  .option('--dir <dir>', 'Extension root directory (defaults to cwd)')
  .option('--url <url>', 'Engine URL (env: ENGINE_URL, or ZVELTIO_URL)')
  .option('--name <name>', 'Extension name (default: read from manifest.json)')
  .action((job, opts) => extensionRunJobCommand(job, opts));

ext
  .command('pack')
  .description(
    'Bundle engine/index.ts → engine/index.js (target=bun, ESM) and write engine + integrity blocks into manifest.json. Required before publish on v2 channels.',
  )
  .option('--dir <dir>', 'Extension root directory (defaults to cwd)')
  .option('--sourcemap', 'Emit engine/index.js.map alongside the bundle')
  .option('--no-manifest-update', 'Build the bundle but do not patch manifest.json')
  .option('--first-party', 'Ignored; kept so existing scripts keep working')
  .action(async (opts) => {
    const { extensionPackCommand } = await import('./commands/extension-pack.js');
    return extensionPackCommand(opts);
  });

ext
  .command('sign')
  .description(
    'Sign an extension directory with your own key (level 3, private): the engine loads it when OPERATOR_PUBLIC_KEYS_JSON lists the key',
  )
  .option('--dir <dir>', 'Extension root directory (defaults to cwd)')
  .option('--key-id <id>', 'Signing key id (default: the only key in ~/.zveltio/keys/)')
  .action(async (opts) => {
    const { extensionSignCommand } = await import('./commands/extension-sign.js');
    return extensionSignCommand(opts);
  });

ext
  .command('publish')
  .description(
    'Pack, build, validate, archive, sign, and upload an extension to the registry (S4-05)',
  )
  .option('--dir <dir>', 'Extension root directory (defaults to cwd)')
  .option('--token <token>', 'Registry auth token (env: ZVELTIO_REGISTRY_TOKEN)')
  .option('--registry-url <url>', 'Registry base URL (env: ZVELTIO_REGISTRY_URL)')
  .option('--key-id <id>', 'Signing key id (default: the only key in ~/.zveltio/keys/)')
  .option('--output <dir>', 'Local-only mode: write .zvext + .sig here, skip upload')
  .option('--no-build', 'Skip both engine pack and Studio build')
  .option('--no-pack', 'Skip engine pack (use existing engine/index.js if present)')
  .option('--no-validate', 'Skip the validate step (NOT recommended)')
  .option('--dry-run', 'Run validate + pack + build, skip archive/sign/upload')
  .option('--first-party', 'Ignored; kept so existing scripts keep working')
  .action((opts) => extensionPublishCommand(opts));

ext
  .command('status <name>')
  .description('Show marketplace submission status (pending / published / rejected / taken_down)')
  .option('--registry-url <url>', 'Registry base URL (env: ZVELTIO_REGISTRY_URL)')
  .action(async (name: string, opts) => {
    const { extensionStatusCommand } = await import('./commands/extension-status.js');
    await extensionStatusCommand(name, opts);
  });

ext
  .command('validate')
  .description(
    'Pre-publish checks: manifest schema, peerDeps allow-list, collections and views, bundle quota (S4-04)',
  )
  .option('--dir <dir>', 'Extension root directory (defaults to cwd)')
  .option('--first-party', 'Ignored; kept so existing scripts keep working')
  .action((opts) => extensionValidateCommand(opts));

// ── zveltio keys <subcommand> ────────────────────────────────────────────────
// Ed25519 keypairs used to sign published extension archives (S4-05).
const keys = program.command('keys').description('Manage Ed25519 keypairs for signing extensions');

keys
  .command('generate')
  .description('Generate a new keypair and store it in ~/.zveltio/keys/')
  .option('--id <id>', 'Stable identifier for the key (random if omitted)')
  .option('--force', 'Overwrite an existing key with the same id')
  .action((opts) => keysGenerateCommand(opts));

keys
  .command('list')
  .description('List keypairs stored in ~/.zveltio/keys/')
  .action(() => keysListCommand());

keys
  .command('export <keyId>')
  .description(
    'Print the public key as a trusted-key JSON entry (for OPERATOR_PUBLIC_KEYS_JSON or REGISTRY_PUBLIC_KEYS_JSON)',
  )
  .action((keyId: string) => keysExportCommand(keyId));

// ── zveltio admin marketplace ────────────────────────────────────────────────
// Registry review-queue commands (alpha.129). All require admin session
// cookie via --cookie or ZVELTIO_ADMIN_COOKIE.
const admin = program.command('admin').description('Registry admin commands (operator-only)');
const adminMarketplace = admin
  .command('marketplace')
  .description('Review-queue management for community extension submissions');

adminMarketplace
  .command('pending')
  .description('List extension submissions awaiting review')
  .option('--registry-url <url>', 'Registry base URL (env: ZVELTIO_REGISTRY_URL)')
  .option('--cookie <cookie>', 'Admin session cookie (env: ZVELTIO_ADMIN_COOKIE)')
  .action(async (opts) => {
    const { adminMarketplacePending } = await import('./commands/admin-marketplace.js');
    await adminMarketplacePending(opts);
  });

adminMarketplace
  .command('approve <nameOrId>')
  .description('Publish a waiting version')
  .option('--registry-url <url>', 'Registry base URL')
  .option('--cookie <cookie>', 'Admin session cookie')
  .option('--certify', 'You read the source of this version: it is published as `verified`')
  .option('--note <note>', 'Optional internal note for the audit trail')
  .action(async (nameOrId: string, opts) => {
    const { adminMarketplaceApprove } = await import('./commands/admin-marketplace.js');
    await adminMarketplaceApprove(nameOrId, opts);
  });

adminMarketplace
  .command('certify <versionId>')
  .description('Mark a published version as `verified`: you read its source')
  .option('--registry-url <url>', 'Registry base URL')
  .option('--cookie <cookie>', 'Admin session cookie')
  .option('--note <note>', 'Optional internal note for the audit trail')
  .action(async (versionId: string, opts) => {
    const { adminMarketplaceCertify } = await import('./commands/admin-marketplace.js');
    await adminMarketplaceCertify(versionId, opts);
  });

adminMarketplace
  .command('reject <nameOrId>')
  .description('Reject a pending submission with a reason (visible to publisher)')
  .option('--registry-url <url>', 'Registry base URL')
  .option('--cookie <cookie>', 'Admin session cookie')
  .requiredOption('--reason <reason>', 'Rejection reason')
  .action(async (nameOrId: string, opts) => {
    const { adminMarketplaceReject } = await import('./commands/admin-marketplace.js');
    await adminMarketplaceReject(nameOrId, opts);
  });

adminMarketplace
  .command('takedown <extensionId>')
  .description('Pull a previously approved extension (status → taken_down)')
  .option('--registry-url <url>', 'Registry base URL')
  .option('--cookie <cookie>', 'Admin session cookie')
  .requiredOption('--reason <reason>', 'Takedown reason')
  .action(async (id: string, opts) => {
    const { adminMarketplaceTakedown } = await import('./commands/admin-marketplace.js');
    await adminMarketplaceTakedown(id, opts);
  });

adminMarketplace
  .command('publishers')
  .description('List enrolled allowed publishers')
  .option('--registry-url <url>', 'Registry base URL')
  .option('--cookie <cookie>', 'Admin session cookie')
  .action(async (opts) => {
    const { adminMarketplacePublishers } = await import('./commands/admin-marketplace.js');
    await adminMarketplacePublishers(opts);
  });

// Admin team commands (beta.2)
const adminTeam = admin
  .command('team')
  .description('Marketplace admin roster (review-queue access). Owner-only writes.');

adminTeam
  .command('list')
  .description('List current admin team members + roles')
  .option('--registry-url <url>', 'Registry base URL')
  .option('--cookie <cookie>', 'Admin session cookie')
  .action(async (opts) => {
    const { adminTeamList } = await import('./commands/admin-marketplace.js');
    await adminTeamList(opts);
  });

adminTeam
  .command('add <email>')
  .description('Add a user to the admin team (they must have an apps account first)')
  .option('--registry-url <url>', 'Registry base URL')
  .option('--cookie <cookie>', 'Admin session cookie')
  .option('--role <role>', "Role: 'owner' | 'admin'", 'admin')
  .option('--notes <notes>', 'Internal notes')
  .action(async (email: string, opts) => {
    const { adminTeamAdd } = await import('./commands/admin-marketplace.js');
    await adminTeamAdd(email, opts);
  });

adminTeam
  .command('set-role <email> <role>')
  .description("Change a team member's role (owner|admin). Refuses to demote the last owner.")
  .option('--registry-url <url>', 'Registry base URL')
  .option('--cookie <cookie>', 'Admin session cookie')
  .action(async (email: string, role: string, opts) => {
    if (role !== 'owner' && role !== 'admin') {
      console.error(`Invalid role "${role}" — must be 'owner' or 'admin'`);
      process.exit(1);
    }
    const { adminTeamSetRole } = await import('./commands/admin-marketplace.js');
    await adminTeamSetRole(email, role, opts);
  });

adminTeam
  .command('remove <email>')
  .description('Remove a user from the admin team')
  .option('--registry-url <url>', 'Registry base URL')
  .option('--cookie <cookie>', 'Admin session cookie')
  .action(async (email: string, opts) => {
    const { adminTeamRemove } = await import('./commands/admin-marketplace.js');
    await adminTeamRemove(email, opts);
  });

adminMarketplace
  .command('enroll-publisher')
  .description('Add a new publisher to the allowlist (key-based submissions)')
  .option('--registry-url <url>', 'Registry base URL')
  .option('--cookie <cookie>', 'Admin session cookie')
  .requiredOption('--name <name>', 'Publisher display name')
  .requiredOption('--email <email>', 'Publisher contact email')
  .requiredOption('--key-id <keyId>', 'Ed25519 key id (used at signature time)')
  .requiredOption('--key-file <path>', 'Path to JSON file containing the public JWK')
  .option('--tier <tier>', 'Trust tier: first-party | verified | community', 'community')
  .option('--notes <notes>', 'Internal notes')
  .action(async (opts) => {
    const { adminMarketplaceEnrollPublisher } = await import('./commands/admin-marketplace.js');
    await adminMarketplaceEnrollPublisher(opts);
  });

// IMPORTANT: use parseAsync so async action handlers (e.g. `extension publish`,
// `keys generate`) finish before the script exits. With plain `parse()`,
// commander returns immediately and the Bun process exits while the action
// is still mid-await, silently truncating output.
// `addCommand()` copies no settings from the parent, so `zveltio version junk`
// ran and exited 0. Applied to the whole tree, whichever way a command joined it.
const refuseExcessArguments = (cmd: Command): void => {
  cmd.allowExcessArguments(false);
  for (const sub of cmd.commands) refuseExcessArguments(sub);
};
refuseExcessArguments(program);

try {
  await program.parseAsync(process.argv);
} catch (err) {
  // A command refuses with `throw new Error('<what to do>')`, and a failed system
  // call carries a `code`. Uncaught, Bun printed the CLI's source around the throw
  // first. Anything else (a TypeError) is a defect of the CLI and keeps its trace.
  const expected =
    err instanceof Error &&
    (err.constructor === Error || typeof Reflect.get(err, 'code') === 'string');
  if (!expected) throw err;
  console.error(`❌ ${err.message}`);
  process.exit(1);
}
