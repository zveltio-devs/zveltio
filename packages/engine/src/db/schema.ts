/**
 * packages/engine/src/db/schema.ts
 *
 * Complete Kysely type-safe schema for all database tables.
 * NEVER use `as any` in Kysely queries — if a table is missing, add it here.
 *
 * Rules:
 * - System tables: prefix `zv_`
 * - Data/portal tables: prefix `zvd_`
 * - Better-Auth tables: no prefix (user, session, account, verification, twoFactor)
 * - User-created collection tables (`zvd_<collection>`) are dynamic and use db/dynamic.ts
 */

import type { ColumnType, Generated, Insertable, Selectable, Updateable } from 'kysely';

/**
 * A column PostgreSQL hands back as a **string**, not a number.
 *
 * `BIGINT`, `NUMERIC` and `DECIMAL` can hold values an IEEE-754 double cannot
 * represent, so the wire protocol sends them as text and Bun's driver — which
 * has no type-parser hook — passes the text straight through. Verified against
 * PostgreSQL 18 with the engine's own client:
 *
 *     c_bigint  typeof=string   9007199254740993
 *     c_num     typeof=string   1234.56          -- NUMERIC(14,2)
 *     count(*)  typeof=string   1
 *
 * Declaring these `number` was worse than declaring nothing, because it asked
 * `tsc` to certify arithmetic that does not work:
 *
 *     row.size_bytes + 1        // "10241"  — CONCATENATION
 *     (row.a + row.b) - 1       // NaN
 *
 * Only `+` misbehaves. `-`, `*`, `/`, `<` and `>` all coerce and give the right
 * answer, which is why this survives for months and then surfaces somewhere
 * unrelated. And once a `NaN` reaches the database, PostgreSQL stores it in a
 * `NUMERIC` without complaint and compares it as LARGER than every number — so
 * `WHERE balance > 0` says yes to a poisoned row. That is how the leave module
 * came to grant unlimited days.
 *
 * The select side is `string`, so reading one and doing arithmetic is now a type
 * error; run it through `toNumber()` from `lib/numeric.js`. The insert/update
 * sides stay permissive: passing a JS number to PostgreSQL is unambiguous and
 * always was fine — it is only the read direction that lies.
 */
export type PgNumeric = ColumnType<string, number | string, number | string>;

/** {@link PgNumeric} for a nullable column. */
export type PgNumericNull = ColumnType<
  string | null,
  number | string | null,
  number | string | null
>;

/** {@link PgNumeric} for a column with a database default. */
export type PgNumericGenerated = ColumnType<string, number | string | undefined, number | string>;

// ─────────────────────────────────────────────────────────────────────────────
// Better-Auth tables
// ─────────────────────────────────────────────────────────────────────────────

export interface UserTable {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
  image: string | null;
  role: string;
  createdAt: Date;
  updatedAt: Date;
  /**
   * Sign-in blocked (migration 020). NULL and false both mean "may sign in"; true
   * bars only until `banned_until`. Never read alone: ask `userBarred`
   * (lib/security/sso-session.ts), the SQL `zveltio_user_barred` (migration 138).
   */
  banned: boolean | null;
  /** Who placed the ban: `ext:<name>`, `users.import`, or `unknown` (migration 035). NULL iff not banned. */
  ban_source: string | null;
  /** When the ban was placed; NULL if not banned or banned before migration 035. */
  banned_at: Date | null;
  /** When the ban ends; NULL = never (migration 138, ADR 0066). Cleared with the ban. */
  banned_until: Date | null;
  /** The language its mails are written in (migration 163); NULL = the instance's. */
  language: string | null;
  /** Has a browser been learned for it (migration 163, lib/known-browser.ts)? */
  browserSeen: boolean | null;
  /** Was its password last set by a mailed link while it had a second factor (migration 166)? NULL = no. */
  passwordByMail: boolean | null;
}

export interface SessionTable {
  id: string;
  expiresAt: Date;
  token: string;
  createdAt: Date;
  updatedAt: Date;
  ipAddress: string | null;
  userAgent: string | null;
  userId: string;
  /** Has it proven a second factor (migration 155, ADR 0087)? NULL = no. */
  secondFactor: boolean | null;
  /** Refused until it has: opened through the mailbox alone on an account with a factor (migration 161). */
  secondFactorOwed: boolean | null;
}

export interface AccountTable {
  id: string;
  accountId: string;
  providerId: string;
  userId: string;
  accessToken: string | null;
  refreshToken: string | null;
  idToken: string | null;
  accessTokenExpiresAt: Date | null;
  refreshTokenExpiresAt: Date | null;
  scope: string | null;
  password: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface VerificationTable {
  id: string;
  identifier: string;
  value: string;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface TwoFactorTable {
  id: string;
  secret: string;
  backupCodes: string;
  userId: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Core system tables (prefix zv_)
// ─────────────────────────────────────────────────────────────────────────────

export interface ZvMigrationsTable {
  id: Generated<number>;
  name: string;
  applied_at: Generated<Date>;
  /** DOWN SQL persisted alongside each extension migration so uninstall with
   * purgeData=true can replay rollbacks without the original files. Added by
   * migration 071_zv_migrations_down_sql (folded into 001_initial). */
  down_sql: string | null;
}

export interface ZvSchemaVersionsTable {
  id: Generated<number>;
  version: string;
  name: string;
  filename: string;
  checksum: string | null;
  applied_at: Generated<Date>;
  engine_version: string | null;
  execution_ms: number | null;
  rolled_back_at: Date | null;
}

export interface ZvSettingsTable {
  key: string;
  value: unknown; // JSONB
  description: string | null;
  is_public: Generated<boolean>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface ZvLicenseAuditTable {
  id: Generated<string>;
  action: string;
  extension_name: string | null;
  performed_by: string | null;
  performed_at: Generated<Date>;
  ip: string | null;
  user_agent: string | null;
  details: Generated<unknown>; // JSONB DEFAULT '{}'
}

export interface ZvDdlJobsTable {
  id: Generated<string>;
  type: string;
  payload: unknown; // JSONB
  status: 'pending' | 'running' | 'done' | 'failed';
  error: string | null;
  created_by: string | null;
  created_at: Generated<Date>;
  started_at: Date | null;
  completed_at: Date | null;
  retry_count: number;
  max_retries: number;
}

export interface ZvApiKeysTable {
  id: Generated<string>;
  name: string;
  key_hash: string;
  // The BETTER_AUTH_SECRETS version that wrote key_hash; null = BETTER_AUTH_SECRET (126)
  key_hash_version: number | null;
  key_prefix: string;
  // JSONB columns: stored as plain unknown because the Bun.SQL dialect
  // expects callers to pass JSON.stringify(...) values (see admin route
  // INSERTs). Callers that need to READ them should cast at the use site.
  scopes: Generated<unknown>; // JSONB DEFAULT '[]'
  rate_limit: number | null; // the key's own limit, requests per hour (056)
  expires_at: Date | null;
  last_used_at: Date | null;
  is_active: Generated<boolean>; // DEFAULT true
  created_by: string | null;
  created_at: Generated<Date>;
  allowed_ips: unknown; // JSONB array — cast to string[] at the read site
  organization: string | null;
  description: string | null;
  permissions_mode: string | null;
  casbin_subject: string | null;
  request_count: PgNumericGenerated; // BIGINT DEFAULT 0 — read as string
  last_ip: string | null;
  /** When true (default) this key is not constrained by RLS policies. */
  rls_bypass: Generated<boolean>;
  tenant_id: Generated<string>; // migration 021 — route-level tenant isolation
  /** Issued by its owner at /api/me/api-keys; rate-limited as that member (102). */
  member_issued: Generated<boolean>;
}

export interface ZvApiKeyAccessLogTable {
  id: Generated<string>;
  api_key_id: string;
  ip_address: string;
  method: string;
  path: string;
  status_code: number | null; // nullable in migration
  duration_ms: number | null;
  created_at: Generated<Date>;
}

export interface ZvInvitationsTable {
  id: Generated<string>;
  email: string;
  name: string | null;
  role: Generated<string>; // DEFAULT 'member'
  token: string;
  expires_at: Date;
  accepted_at: Date | null;
  accepted_by: string | null;
  invited_by: string | null;
  created_at: Generated<Date>;
  tenant_id: Generated<string>; // NOT NULL since 063; defaults to the request tenant
  /** What its mail was written in (migration 163); the account it makes inherits it. */
  language: string | null;
}

export interface ZvRolesTable {
  id: Generated<string>;
  name: string;
  description: string | null;
  created_at: Generated<Date>;
}

export interface ZvTenantsTable {
  id: Generated<string>;
  slug: string;
  name: string;
  status: Generated<'active' | 'suspended' | 'deleted'>;
  settings: Generated<unknown>; // JSONB DEFAULT '{}'
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
  // Migration 003 — units are a tree of arbitrary depth.
  parent_id: string | null;
  /** A unit is never deleted; dissolution is a date, so historical rows keep a live referent. */
  closed_at: Date | null;
  merged_into: string | null;
  // Migration 174 — a unit's administrator creates units below it (ADR 0110).
  /** How many direct children its administrators may have; the installation's administrator sets it. */
  child_limit: Generated<number>;
  /** Made by the parent's administrator and without any membership yet. */
  awaiting_first_admin: Generated<boolean>;
}

export interface ZvTenantUsersTable {
  id: Generated<string>;
  tenant_id: string;
  user_id: string;
  role: 'owner' | 'admin' | 'member' | 'viewer';
  invited_by: string | null;
  joined_at: Generated<Date>;
  // Migration 003 — the assignment, not the tree, is what gets configured.
  /** How far this assignment READS. */
  read_scope: Generated<'self' | 'subtree' | 'list' | 'org'>;
  /** How far it WRITES data rows (migration 146, ADR 0075 d9): `subtree` only with read_scope subtree | org. */
  write_scope: Generated<'self' | 'subtree'>;
  /** Only for read_scope = 'list'; a CHECK constraint refuses the other combinations. */
  scope_list: string[] | null;
  valid_from: Generated<Date>;
  /** NULL = open-ended. Revocation is a date, which is why the reach is resolved per request. */
  valid_to: Date | null;
}

/**
 * Records moved between units.
 *
 * The row moves; the FACT of the move stays. Not full temporal ownership —
 * that would need columns on all 48 tenant tables — but it answers "who held
 * this file in March" and does not stand in the way of the fuller version.
 */
export interface ZvTenantSharesTable {
  id: Generated<string>;
  owner_tenant_id: string;
  grantee_tenant_id: string;
  collection: string;
  access: 'read' | 'read_write';
  expires_at: Date | null;
  created_by: string | null;
  created_at: Generated<Date>;
}

/** A tenant's own source of a virtual collection (ADR 0088, migration 156). `auth_value` is sealed. */
export interface ZvVirtualSourcesTable {
  tenant_id: string;
  collection: string;
  source_url: string;
  auth_type: 'none' | 'bearer' | 'api_key' | 'basic';
  auth_value: string | null;
  updated_by: string | null;
  updated_at: Generated<Date>;
}

export interface ZvTenantTransfersTable {
  id: Generated<string>;
  table_name: string;
  record_id: string;
  from_tenant: string;
  to_tenant: string;
  moved_at: Generated<Date>;
  moved_by: string | null;
  reason: string | null;
}

export interface ZvEnvironmentsTable {
  id: Generated<string>;
  tenant_id: string;
  name: string;
  slug: string;
  schema_name: string | null; // NULL since migration 043
  is_production: boolean;
  color: string | null;
  settings: unknown; // JSONB
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface ZvFlowsTable {
  id: Generated<string>;
  tenant_id: Generated<string>;
  name: string;
  description: string | null;
  trigger_type: Generated<'manual' | 'on_create' | 'on_update' | 'on_delete' | 'cron' | 'webhook'>;
  trigger_config: Generated<unknown>; // JSONB DEFAULT '{}'
  is_active: Generated<boolean>; // DEFAULT true
  last_run_at: Date | null;
  next_run_at: Date | null;
  created_by: string | null;
  /** ADR 0004: the role it runs as; NULL once that role was deleted. */
  run_as_role: Generated<string | null>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface ZvFlowStepsTable {
  id: Generated<string>;
  flow_id: string;
  step_order: Generated<number>; // DEFAULT 0
  name: string;
  type:
    | 'run_script'
    | 'send_email'
    | 'webhook'
    | 'condition'
    | 'send_notification'
    | 'export_collection'
    | 'create_record'
    | 'update_record'
    | 'delete_record'
    | 'run_action';
  config: Generated<unknown>; // JSONB DEFAULT '{}'
  on_error: Generated<'stop' | 'continue' | 'retry'>; // DEFAULT 'stop'
  created_at: Generated<Date>;
}

export interface ZvFlowRunsTable {
  id: Generated<string>;
  flow_id: string;
  status: Generated<'running' | 'success' | 'failed' | 'cancelled'>; // DEFAULT 'running'
  trigger_data: unknown; // JSONB (nullable)
  output: unknown; // JSONB (nullable)
  error: string | null;
  started_at: Generated<Date>;
  finished_at: Date | null;
  /** The write's event id (ADR 0035); NULL on manual and cron runs. */
  event_id: string | null;
  /** When the process executing the run last said it is alive (migration 160). */
  beat_at: Date | null;
}

export interface ZvFlowDlqTable {
  id: Generated<string>;
  flow_id: string;
  payload: unknown; // JSONB
  error: string | null;
  attempt_count: Generated<number>;
  created_at: Generated<Date>;
}

export interface ZvWebhooksTable {
  id: Generated<string>;
  name: string;
  url: string;
  method: 'POST' | 'PUT' | 'PATCH';
  headers: unknown; // JSONB
  events: unknown; // JSONB — string[]
  collections: unknown; // JSONB — string[]
  active: boolean;
  secret: string | null;
  retry_attempts: number;
  timeout: number;
  created_by: string | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface ZvWebhookDeliveriesTable {
  id: Generated<string>;
  webhook_id: string;
  /** The event's id (ADR 0035); NULL on rows written before it. */
  event_id: string | null;
  payload: unknown; // JSONB
  url: string;
  method: string;
  headers: unknown; // JSONB
  attempt: number;
  max_attempts: number;
  status: string;
  response_body: string | null;
  error: string | null;
  delivered_at: Date | null;
  created_at: Generated<Date>;
}

export interface ZvNotificationsTable {
  id: Generated<string>;
  user_id: string;
  title: string;
  message: string;
  type: Generated<string>; // DEFAULT 'info'
  action_url: string | null;
  is_read: Generated<boolean>; // DEFAULT false
  source: string | null;
  metadata: Generated<unknown>; // JSONB DEFAULT '{}'
  created_at: Generated<Date>;
}

export interface ZvPushSubscriptionsTable {
  id: Generated<string>;
  user_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  user_agent: string | null;
  created_at: Generated<Date>;
}

export interface ZvdPushTokensTable {
  id: Generated<string>;
  user_id: string;
  token: string;
  platform: 'fcm' | 'apns' | 'web';
  device_name: string | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface ZvMediaFoldersTable {
  id: Generated<string>;
  tenant_id: Generated<string>; // 010_media_tenant_isolation
  name: string;
  parent_id: string | null;
  created_by: string | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
  deleted_at: Date | null; // soft-delete (037_cloud_storage)
}

export interface ZvMediaFilesTable {
  id: Generated<string>;
  tenant_id: Generated<string>; // 010_media_tenant_isolation
  folder_id: string | null;
  filename: string;
  original_name: string;
  mimetype: string;
  size: PgNumericGenerated; // BIGINT DEFAULT 0 — read as string
  storage_path: string;
  url: string | null; // nullable in migration
  width: number | null;
  height: number | null;
  metadata: unknown; // JSONB
  created_by: string | null;
  /** The API key that uploaded it, when one did (migration 021). */
  created_by_api_key: string | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
  /**
   * `tenant` — the shared asset library, readable by anyone in the tenant.
   * `personal` — the uploader's own file (migration 028). Listing every
   * colleague's uploads to every logged-in user is not what a Business OS for
   * companies and public institutions should do by default.
   */
  visibility: Generated<'tenant' | 'personal'>;
  title: string | null;
  description: string | null;
  alt_text: string | null;
  thumbnail_url: string | null;
  duration_seconds: number | null;
  // 037_cloud_storage adds soft-delete trio:
  deleted_at: Date | null;
  deleted_by: string | null;
  restore_folder_id: string | null;
}

/** An upload in parts, until whole (ADR 0083, migration 153). Seen by its uploader alone. */
export interface ZvUploadsTable {
  /** Also the file's id once whole. */
  id: Generated<string>;
  tenant_id: string;
  created_by: string | null;
  created_by_api_key: string | null;
  /** Stored for this user (ADR 0054), whose quota it holds. */
  owner: string | null;
  folder_id: string | null;
  original_name: string;
  type_hint: string | null;
  is_public: Generated<boolean>;
  size: PgNumeric; // BIGINT, declared and reserved
  received: PgNumericGenerated; // BIGINT, the offset
  storage_path: string | null;
  mimetype: string | null;
  width: number | null;
  height: number | null;
  store_upload_id: string | null;
  parts: Generated<unknown>; // JSONB
  leased_until: Date | null;
  expires_at: Date;
  created_at: Generated<Date>;
}

export interface ZvMediaTagsTable {
  id: Generated<string>;
  name: string;
  color: string | null;
  created_at: Generated<Date>;
  tenant_id: Generated<string>; // 012_media_tags_tenant_isolation
}

export interface ZvMediaFileTagsTable {
  file_id: string;
  tag_id: string;
  tenant_id: Generated<string>; // 012_media_tags_tenant_isolation
}

export interface ZvMediaVersionsTable {
  id: Generated<string>;
  file_id: string;
  version_num: number;
  storage_path: string;
  size_bytes: PgNumeric; // BIGINT — read as string
  mime_type: string;
  checksum: string | null;
  uploaded_by: string | null;
  created_at: Generated<Date>;
}

export interface ZvMediaSharesTable {
  id: Generated<string>;
  file_id: string | null;
  folder_id: string | null;
  token: string;
  share_type: string;
  password_hash: string | null;
  expires_at: Date | null;
  max_downloads: number | null;
  download_count: number;
  created_by: string | null;
  is_active: boolean;
  created_at: Generated<Date>;
  tenant_id: Generated<string | null>; // 023_media_tables_rls
}

export interface ZvStorageQuotasTable {
  user_id: string;
  quota_bytes: PgNumeric; // BIGINT — read as string
  used_bytes: PgNumeric; // BIGINT — read as string
  updated_at: Generated<Date>;
}

export interface ZvImportLogsTable {
  id: Generated<string>;
  collection: string;
  /**
   * Extension-owned vocabulary (`data/import`) — migration 048.
   *
   * The engine-era columns (`file_format`, `processed_rows`, `success_rows`,
   * `error_rows`, `options`) may or may not still exist physically: dropping
   * them is `contractImportLogs` in lib/data/import-logs-contract.ts, which an
   * operator triggers with ZVELTIO_IMPORT_LOGS_CONTRACT=1 once their fleet is
   * past the engine that still served `/api/import`. Omitted here either way —
   * nothing in the engine reads them, and every one is `NOT NULL DEFAULT`, so
   * an insert that never mentions them succeeds while they remain.
   */
  format: string;
  /** NOT NULL since 001; the extension always supplies one ('import' when inline). */
  filename: string;
  status: string;
  total_rows: number;
  imported_rows: number;
  failed_rows: number;
  errors: unknown; // JSONB
  created_by: string | null;
  tenant_id: Generated<string>;
  created_at: Generated<Date>;
  completed_at: Date | null;
}

export interface ZvBackupsTable {
  id: Generated<string>;
  filename: string;
  size_bytes: PgNumericNull; // BIGINT — read as string
  status: string;
  error: string | null;
  notes: string | null;
  created_by: string | null;
  created_at: Generated<Date>;
  completed_at: Date | null;
  schedule_id: string | null; // migration 037 — the schedule that wrote it
}

export interface ZvBackupSchedulesTable {
  id: Generated<string>;
  name: string;
  cron_expression: Generated<string>; // DEFAULT '0 2 * * *'
  retention_count: Generated<number>; // DEFAULT 7
  storage_destination: Generated<'local' | 's3' | 'both'>; // DEFAULT 'local'
  s3_bucket: string | null;
  s3_prefix: string | null;
  notify_on_failure: Generated<boolean>; // DEFAULT true
  notify_emails: Generated<string[]>; // TEXT[] DEFAULT '{}'
  is_active: Generated<boolean>; // DEFAULT true
  last_run_at: Date | null;
  last_run_status: string | null;
  next_run_at: Date | null;
  created_by: string;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface ZvErdLayoutsTable {
  id: Generated<string>;
  user_id: string;
  collection_name: string;
  x: number;
  y: number;
  updated_at: Generated<Date>;
}

export interface ZvExtensionRegistryTable {
  id: Generated<string>;
  name: string;
  display_name: string;
  description: string | null;
  category: Generated<string>; // DB DEFAULT 'custom'
  version: Generated<string>; // DB DEFAULT '1.0.0'
  author: string | null;
  is_installed: boolean;
  is_enabled: boolean;
  config: unknown; // JSONB
  installed_at: Date | null;
  enabled_at: Date | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
  /** null = global (all tenants); set = enabled only for this tenant */
  tenant_id: string | null;
  /** Last load/hot-load failure, persisted so it survives restart + shows in
   * /api/extensions. null = loaded clean. */
  last_load_error: string | null;
  last_load_at: Date | null;
  /**
   * Capabilities an administrator consented to, as a JSON array of strings.
   * The manifest DECLARES; this records what was GRANTED, so an update cannot
   * widen an extension's power on its own say-so. null = install predating
   * consent tracking (grandfathered to whatever the manifest declares).
   */
  granted_capabilities: unknown; // JSONB: string[] | null
  /**
   * SHA-256 of the archive this extension was installed from, with the version
   * it belonged to. Re-downloading the same `installed_version` must produce
   * the same digest — the registry's own declared hash and signature only prove
   * what it is serving today, not that a published version stayed unchanged.
   */
  installed_sha256: string | null;
  installed_version: string | null;
  /** Superseded by `zv_extension_forward_approvals` (migration 071); not read. */
  approved_forward_credentials: unknown;
  /**
   * The manifest.json the engine last read for it, on god's row only (migration
   * 100). What it claims is read from here, so the claim outlives its files.
   * null = never read: the claim is unknown.
   */
  manifest: unknown; // JSONB
}

/**
 * Route `forwardCredentials` an operator approved, per extension name, as
 * "<METHOD> <path>" -> headers (migration 071; path-only keys before v2 entry 7
 * match no route, so forward nothing). Keyed by name, not by registry row: an
 * extension loaded from ZVELTIO_EXTENSIONS has none. No row = nothing forwarded.
 */
export interface ZvExtensionForwardApprovalsTable {
  name: string;
  approved: unknown; // JSONB: Record<string, string[]>
  approved_at: Generated<Date>;
}

/**
 * Default grants (role, '*', resource, action) an operator revoked (migration
 * 086); `materializeDefaultGrants` skips them. Written by the Casbin adapter.
 */
export interface ZvDefaultGrantRevocationsTable {
  role: string;
  resource: string;
  action: string;
  revoked_at: Generated<Date>;
}

export interface ZvEdgeFunctionsTable {
  id: Generated<string>;
  tenant_id: Generated<string>;
  name: string;
  display_name: string | null;
  description: string | null;
  code: string;
  runtime: Generated<string>;
  http_method: string;
  path: string;
  is_active: Generated<boolean>;
  timeout_ms: number;
  env_vars: unknown; // JSONB
  /** Hosts the function may reach (061); NULL declares nothing. */
  egress: string[] | null;
  created_by: string | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface ZvEdgeFunctionLogsTable {
  id: Generated<string>;
  tenant_id: Generated<string>;
  function_id: string;
  status: number;
  duration_ms: number | null;
  request_body: unknown; // JSONB
  response_body: unknown; // JSONB
  error: string | null;
  created_at: Generated<Date>;
  request_id: string | null;
}

export interface ZvAuditLogTable {
  id: Generated<string>;
  event_type: string;
  user_id: string | null;
  resource_id: string | null;
  resource_type: string | null;
  metadata: unknown; // JSONB
  ip: string | null;
  /** NULL = an instance-level event (migration 040). */
  tenant_id: string | null;
  created_at: Generated<Date>;
}

export interface ZvRevisionsTable {
  id: Generated<string>;
  collection: string;
  record_id: string;
  action: string;
  data: unknown; // JSONB
  delta: unknown; // JSONB
  user_id: string | null;
  tenant_id: Generated<string>;
  /** 143: the writer's unit when it is not the row's (ADR 0075); NULL = the row's. */
  actor_tenant_id: string | null;
  created_at: Generated<Date>;
}

export interface ZvRequestLogsTable {
  id: PgNumericGenerated; // BIGSERIAL — read as string
  method: string;
  path: string;
  status: number;
  duration_ms: number;
  user_id: string | null;
  ip: string | null;
  user_agent: string | null;
  created_at: Generated<Date>;
  request_id: string | null;
}

export interface ZvSlowQueriesTable {
  id: Generated<string>;
  method: string;
  path: string;
  query_params: unknown; // JSONB
  status_code: number;
  duration_ms: number;
  created_at: Generated<Date>;
}

export interface ZvRateLimitConfigsTable {
  id: Generated<string>;
  key_prefix: string;
  // Defaults are seeded in the migration so callers can INSERT just key_prefix.
  window_ms: Generated<number>;
  max_requests: Generated<number>;
  is_active: Generated<boolean>;
  description: string | null;
  updated_by: string | null;
  updated_at: Generated<Date>;
}

export interface ZvdColumnPermissionsTable {
  id: Generated<string>;
  collection_name: string;
  column_name: string; // '*' for all columns
  role: string; // '*' for all roles
  can_read: boolean;
  can_write: boolean;
  /** 173: the extension whose load wrote it; NULL is an administrator's. */
  owner_extension: string | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

/** ADR 0102 d8: what an administrator permits on one field. */
export interface ZvFieldPermitsTable {
  id: Generated<string>;
  collection_name: string;
  field_name: string;
  permit: string;
  created_at: Generated<Date>;
}

export interface ZvPitrConfigTable {
  id: Generated<string>;
  is_enabled: boolean;
  wal_archive_path: string | null;
  retention_days: number;
  last_base_backup_at: Date | null;
  last_wal_segment: string | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface ZvPitrRestorePointsTable {
  id: Generated<string>;
  name: string;
  description: string | null;
  lsn: string;
  recorded_at: Generated<Date>;
  created_by: string | null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Data/content tables (prefix zvd_)
// ─────────────────────────────────────────────────────────────────────────────

export interface ZvdCollectionsTable {
  id: Generated<string>;
  name: string;
  display_name: string | null;
  icon: Generated<string | null>; // DEFAULT 'Table'
  route_group: Generated<string | null>; // DEFAULT 'private'
  is_permissioned: Generated<boolean>; // DEFAULT true
  sort: Generated<number | null>; // DEFAULT 99
  singular_name: string | null;
  description: string | null;
  fields: Generated<unknown>; // JSONB DEFAULT '[]'
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
  source_type: Generated<string>; // 031: NOT NULL DEFAULT 'collection'
  virtual_config: unknown; // JSONB nullable
  is_managed: Generated<boolean>; // DEFAULT true
  is_system: Generated<boolean>; // DEFAULT false
  schema_locked: Generated<boolean>; // DEFAULT false
  has_trgm: Generated<boolean>; // 059: DEFAULT false (pg_trgm full-text)
  owner_extension: string | null; // 103: the declaring extension (ADR 0012)
  declared_file: unknown; // 104: JSONB, the extension's file as its last apply wrote it
  default_grants: Generated<boolean>; // 104: DEFAULT true
  written_by: string | null; // 106: 'actions' — written only by its extension's actions
  translations: Generated<unknown>; // 141: JSONB NOT NULL DEFAULT '{}', per locale (ADR 0073)
  read_reach: Generated<string>; // 142: 'member' | 'tree' (ADR 0074)
  write_reach: Generated<string>; // 142: 'member' | 'tree', tree only with read_reach tree
}

export interface ZvdRelationsTable {
  id: Generated<string>;
  name: string;
  type: string;
  source_collection: string;
  source_field: string;
  target_collection: string;
  target_field: string | null;
  junction_table: string | null;
  foreign_key_constraint: string | null;
  on_delete: string | null;
  on_update: string | null;
  metadata: unknown; // JSONB
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface ZvdPermissionsTable {
  id: Generated<string>;
  ptype: string;
  v0: string;
  v1: string;
  v2: string;
  v3: string | null;
  v4: string | null;
  v5: string | null;
  created_at: Generated<Date>;
}

export interface ZvdWebhooksTable {
  id: Generated<string>;
  name: string;
  url: string;
  method: string;
  headers: unknown; // JSONB
  events: unknown; // JSONB
  collections: unknown; // JSONB
  active: boolean;
  secret: string | null;
  retry_attempts: number;
  timeout: number;
  created_by: string | null;
  tenant_id: Generated<string>;
  /** ADR 0004: the role its payloads are read as; NULL once that role was deleted. */
  run_as_role: Generated<string | null>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface ZvdWebhookDeliveriesTable {
  id: Generated<string>;
  webhook_id: string;
  /** The event's id (ADR 0035); NULL on rows written before it. */
  event_id: string | null;
  payload: unknown; // JSONB
  url: string;
  method: string;
  headers: unknown; // JSONB
  attempt: number;
  max_attempts: number;
  status: string;
  response_body: string | null;
  error: string | null;
  delivered_at: Date | null;
  tenant_id: Generated<string>;
  created_at: Generated<Date>;
}

// Extension-owned tables are NOT declared here.
//
// i18n (`i18n/translations`) and CRM (`crm`) used to ship types in this file
// when those domains lived in the engine. They do not anymore. Same rule as
// `zvd_invoices`, `zv_ro_documents`, `zvd_pos_orders`: extensions reach their
// own tables through `ctx.db`. `schema.generated.ts` may still list them when
// codegen sees extension migrations — that is fine and separate from this
// hand-written core schema.
//
// Three of the `ai` extension's tables sat below this comment while it said
// they could not: `zv_ai_providers`, `zvd_ai_embeddings` and
// `zvd_ai_search_config`. No engine migration creates any of them —
// `ai/engine/migrations/001_initial.sql` does — and no engine file referenced
// their types. They were a declaration of something the engine neither owns nor
// touches, and they had already gone stale: the drift report named `tenant_id`
// missing from all three, a column the extension's own later migration added
// and this copy never followed. A copy that nothing reads cannot be noticed
// when it goes wrong.
//
// `zv_doc_templates` stays, and the difference is worth stating: the ENGINE's
// `001_initial.sql` still creates it. While that is true it is the engine's by
// creation, and removing its type would be drift, not tidying. It leaves here
// when the engine stops declaring it — as `zv_quality_scans` and
// `zv_quality_issues` did with migration 109.

// ─────────────────────────────────────────────────────────────────────────────
// Portal tables — OLD (kept for backward compat, renamed in migration 061)
// ─────────────────────────────────────────────────────────────────────────────

export interface ZvdPortalThemeTable {
  id: Generated<string>;
  tenant_id: string | null;
  app_name: string;
  logo_url: string | null;
  favicon_url: string | null;
  color_primary: string;
  color_secondary: string;
  color_accent: string;
  color_neutral: string;
  color_base_100: string;
  color_base_200: string;
  color_base_300: string;
  font_family: string;
  font_size_base: string;
  border_radius: string;
  color_scheme: 'light' | 'dark' | 'auto';
  custom_css: string | null;
  nav_position: string;
  footer_text: string | null;
  meta_title: string | null;
  meta_description: string | null;
  updated_at: Generated<Date>;
}

export interface ZvdPortalPagesTable {
  id: Generated<string>;
  tenant_id: string | null;
  slug: string;
  title: string;
  icon: string | null;
  description: string | null;
  layout: string;
  is_active: boolean;
  is_homepage: boolean;
  auth_required: boolean;
  allowed_roles: string[];
  parent_id: string | null;
  sort_order: number;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface ZvdPortalSectionsTable {
  id: Generated<string>;
  tenant_id: string | null;
  page_id: string;
  view_type: string;
  title: string | null;
  collection: string | null;
  collection_view_id: string | null;
  config: unknown; // JSONB
  sort_order: number;
  col_span: number;
  is_visible: boolean;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface ZvdCollectionViewsTable {
  id: Generated<string>;
  tenant_id: string | null;
  collection: string;
  name: string;
  view_type: string;
  config: unknown; // JSONB
  is_default: boolean;
  created_by: string | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

// ─────────────────────────────────────────────────────────────────────────────
// Content/workflow tables
// ─────────────────────────────────────────────────────────────────────────────

export interface ZvSavedQueriesTable {
  id: Generated<string>;
  name: string;
  description: string | null;
  collection: string;
  config: unknown; // JSONB
  is_shared: boolean;
  created_by: string | null;
  tenant_id: Generated<string>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface ZvValidationRulesTable {
  id: Generated<string>;
  collection: string;
  field_name: string;
  rule_type: string;
  nl_description: string | null;
  rule_config: unknown; // JSONB
  error_message: string | null;
  is_active: boolean;
  /** NULL: an instance rule. A tenant id: that tenant's own rule (migration 092). */
  tenant_id: string | null;
  created_by: string | null;
  /** 173: the extension whose load wrote it; NULL is an administrator's. */
  owner_extension: string | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface ZvDashboardsTable {
  // Schema reconciled across 026/067/069 migrations — both sets of columns
  // physically exist on the table. Routes use the 067+ columns (layout,
  // is_public, tags); 026 columns (icon, is_default) are legacy.
  id: Generated<string>;
  name: string;
  description: string | null;
  icon: Generated<string | null>; // legacy from 026, default 'BarChart'
  is_default: Generated<boolean>; // legacy from 026
  layout: Generated<unknown>; // JSONB, from 067
  is_public: Generated<boolean>; // from 067
  tags: Generated<unknown>; // TEXT[] from 069
  last_viewed_at: Date | null; // from 068
  view_count: Generated<number>; // from 068
  created_by: string | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
  tenant_id: Generated<string>; // 013_dashboards_tenant_isolation
}

export interface ZvPanelsTable {
  // Same 026/067 split: 026 has (name, position_x/y, width, height),
  // 067 has (title, position JSONB, refresh_interval). 069+002 reconcile
  // adds the missing pieces. Routes use the 067 column names (title,
  // position). `name` is kept as a legacy nullable column for instances
  // upgraded from the pre-067 schema.
  id: Generated<string>;
  dashboard_id: string;
  name: string | null; // legacy from 026, no longer NOT NULL after 002
  title: string | null; // from 067 + 002 backfill
  type: Generated<string>; // DEFAULT 'table'
  query: string; // TEXT, not JSONB
  config: Generated<unknown>; // JSONB DEFAULT '{}'
  position: Generated<unknown>; // JSONB DEFAULT '{}', from 067
  position_x: Generated<number>; // legacy from 026, DEFAULT 0
  position_y: Generated<number>; // legacy from 026, DEFAULT 0
  width: Generated<number>; // legacy from 026, DEFAULT 6
  height: Generated<number>; // legacy from 026, DEFAULT 4
  refresh_interval: number | null; // from 067
  last_executed_at: Date | null; // from 068
  avg_execution_ms: number | null; // from 068
  error_count: Generated<number>; // from 068
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface ZvdDashboardSharesTable {
  id: Generated<string>;
  dashboard_id: string;
  shared_with_user_id: string | null;
  shared_with_role: string | null;
  permission: Generated<'view' | 'edit'>;
  created_by: string;
  created_at: Generated<Date>;
}

export interface ZvdPanelCacheTable {
  id: Generated<string>;
  panel_id: string;
  result: Generated<unknown>;
  row_count: Generated<number>;
  executed_at: Generated<Date>;
  expires_at: Generated<Date>;
  execution_ms: Generated<number>;
}

export interface ZvdInsightSavedQueriesTable {
  id: Generated<string>;
  name: string;
  description: string | null;
  query: string;
  tags: Generated<unknown>;
  is_public: Generated<boolean>;
  use_count: Generated<number>;
  created_by: string;
  /** Migration 031. `is_public` means "shared with my organisation". */
  tenant_id: Generated<string>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface ZvdDashboardSubscriptionsTable {
  id: Generated<string>;
  dashboard_id: string;
  user_id: string;
  email: string;
  frequency: Generated<'daily' | 'weekly' | 'monthly'>;
  day_of_week: number | null;
  hour_of_day: Generated<number>;
  last_sent_at: Date | null;
  is_active: Generated<boolean>;
  created_at: Generated<Date>;
}

export interface ZvDocTemplatesTable {
  id: Generated<string>;
  name: string;
  type: string;
  description: string | null;
  template_html: string | null;
  template_text: string | null;
  variables: unknown; // JSONB
  source_collection: string | null;
  field_mapping: unknown; // JSONB
  prefix: string | null;
  counter: number;
  is_active: boolean;
  created_by: string | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface ZvSchemaBranchesTable {
  id: Generated<string>;
  name: string;
  description: string | null;
  base_schema: unknown; // JSONB
  branch_schema: unknown; // JSONB
  status: string;
  changes: unknown; // JSONB
  created_by: string | null;
  merged_by: string | null;
  merged_at: Date | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface ZvRecordCommentsTable {
  id: Generated<string>;
  collection: string;
  record_id: string;
  comment: string;
  user_id: string | null;
  parent_id: string | null;
  is_resolved: boolean;
  tenant_id: Generated<string>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

// Mail tables
export interface ZvMailAccountsTable {
  id: Generated<string>;
  user_id: string;
  name: string;
  email_address: string;
  display_name: string | null;
  imap_host: string | null;
  imap_port: number | null;
  imap_secure: boolean;
  imap_user: string | null;
  imap_password: string | null;
  smtp_host: string | null;
  smtp_port: number | null;
  smtp_secure: boolean;
  smtp_user: string | null;
  smtp_password: string | null;
  is_default: boolean;
  is_active: boolean;
  last_sync_at: Date | null;
  sync_error: string | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
  oauth2_provider: string | null;
  oauth2_access_token: string | null;
  oauth2_refresh_token: string | null;
  oauth2_expires_at: Date | null;
  imap_idle_supported: boolean;
  sieve_host: string | null;
  sieve_port: number | null;
}

export interface ZvMailFoldersTable {
  id: Generated<string>;
  account_id: string;
  name: string;
  path: string;
  type: string | null;
  unread_count: number;
  total_count: number;
  last_uid: number | null;
  created_at: Generated<Date>;
}

export interface ZvMailMessagesTable {
  id: Generated<string>;
  account_id: string;
  folder_id: string;
  message_id: string | null;
  uid: number | null;
  thread_id: string | null;
  from_address: string;
  from_name: string | null;
  to_addresses: unknown; // JSONB
  cc_addresses: unknown; // JSONB
  bcc_addresses: unknown; // JSONB
  reply_to: string | null;
  subject: string | null;
  body_text: string | null;
  body_html: string | null;
  snippet: string | null;
  is_read: boolean;
  is_starred: boolean;
  is_draft: boolean;
  has_attachments: boolean;
  sent_at: Date | null;
  received_at: Date | null;
  tags: unknown; // JSONB
  raw_headers: unknown; // JSONB
  created_at: Generated<Date>;
  priority: string | null;
  read_receipt_requested: boolean;
  read_receipt_sent: boolean;
  is_encrypted: boolean;
  is_signed: boolean;
  references_header: string | null;
  in_reply_to: string | null;
}

export interface ZvMailAttachmentsTable {
  id: Generated<string>;
  message_id: string;
  filename: string;
  mime_type: string;
  size_bytes: PgNumeric; // BIGINT — read as string
  storage_path: string | null;
  content_id: string | null;
  is_inline: boolean;
  created_at: Generated<Date>;
}

export interface ZvMailIdentitiesTable {
  id: Generated<string>;
  account_id: string;
  email_address: string;
  display_name: string | null;
  reply_to: string | null;
  bcc_self: boolean;
  is_default: boolean;
  sort_order: number;
  signature_id: string | null;
  created_at: Generated<Date>;
}

export interface ZvMailSignaturesTable {
  id: Generated<string>;
  user_id: string;
  name: string;
  body_html: string;
  body_text: string | null;
  is_default: boolean;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface ZvMailDraftsTable {
  id: Generated<string>;
  account_id: string;
  identity_id: string | null;
  to_addresses: unknown; // JSONB
  cc_addresses: unknown; // JSONB
  bcc_addresses: unknown; // JSONB
  subject: string | null;
  body_html: string | null;
  body_text: string | null;
  in_reply_to: string | null;
  references_hdr: string | null;
  reply_type: string | null;
  original_msg_id: string | null;
  attachments: unknown; // JSONB
  priority: string | null;
  request_read_receipt: boolean;
  imap_uid: number | null;
  auto_saved_at: Date | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface ZvMailFiltersTable {
  id: Generated<string>;
  account_id: string;
  name: string;
  is_active: boolean;
  sort_order: number;
  conditions: unknown; // JSONB
  actions: unknown; // JSONB
  sieve_script: string | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface ZvMailContactsTable {
  id: Generated<string>;
  user_id: string;
  email: string;
  display_name: string | null;
  company: string | null;
  phone: string | null;
  frequency: number;
  last_used_at: Date | null;
  source: string | null;
  created_at: Generated<Date>;
}

export interface ZvMailPgpKeysTable {
  id: Generated<string>;
  user_id: string;
  email: string;
  public_key: string;
  private_key: string | null;
  fingerprint: string;
  is_own: boolean;
  expires_at: Date | null;
  created_at: Generated<Date>;
}

// ─────────────────────────────────────────────────────────────────────────────
// Complete Database interface — used as Kysely<DbSchema>
// ─────────────────────────────────────────────────────────────────────────────

export interface DbSchema {
  // Better-Auth
  user: UserTable;
  session: SessionTable;
  account: AccountTable;
  verification: VerificationTable;
  twoFactor: TwoFactorTable;

  // System (prefix zv_)
  zv_migrations: ZvMigrationsTable;
  zv_schema_versions: ZvSchemaVersionsTable;
  zv_settings: ZvSettingsTable;
  zv_license_audit: ZvLicenseAuditTable;
  zv_ddl_jobs: ZvDdlJobsTable;
  zv_api_keys: ZvApiKeysTable;
  zv_api_key_access_log: ZvApiKeyAccessLogTable;
  zv_roles: ZvRolesTable;
  zv_invitations: ZvInvitationsTable;
  zv_tenants: ZvTenantsTable;
  zv_tenant_users: ZvTenantUsersTable;
  zv_tenant_shares: ZvTenantSharesTable;
  zv_tenant_transfers: ZvTenantTransfersTable;
  zv_virtual_sources: ZvVirtualSourcesTable;
  zv_environments: ZvEnvironmentsTable;
  zv_flows: ZvFlowsTable;
  zv_flow_steps: ZvFlowStepsTable;
  zv_flow_runs: ZvFlowRunsTable;
  zv_flow_dlq: ZvFlowDlqTable;
  zv_webhooks: ZvWebhooksTable;
  zv_webhook_deliveries: ZvWebhookDeliveriesTable;
  zv_notifications: ZvNotificationsTable;
  zv_push_subscriptions: ZvPushSubscriptionsTable;
  zvd_push_tokens: ZvdPushTokensTable;
  zv_media_folders: ZvMediaFoldersTable;
  zv_media_files: ZvMediaFilesTable;
  zv_uploads: ZvUploadsTable;
  zv_media_tags: ZvMediaTagsTable;
  zv_media_file_tags: ZvMediaFileTagsTable;
  zv_media_versions: ZvMediaVersionsTable;
  zv_media_shares: ZvMediaSharesTable;
  zv_storage_quotas: ZvStorageQuotasTable;
  zv_import_logs: ZvImportLogsTable;
  zv_backups: ZvBackupsTable;
  zv_backup_schedules: ZvBackupSchedulesTable;
  zv_erd_layouts: ZvErdLayoutsTable;
  zv_extension_registry: ZvExtensionRegistryTable;
  zv_extension_forward_approvals: ZvExtensionForwardApprovalsTable;
  zv_default_grant_revocations: ZvDefaultGrantRevocationsTable;
  zv_edge_functions: ZvEdgeFunctionsTable;
  zv_edge_function_logs: ZvEdgeFunctionLogsTable;
  zv_audit_log: ZvAuditLogTable;
  zv_revisions: ZvRevisionsTable;
  zv_slow_queries: ZvSlowQueriesTable;
  zv_request_logs: ZvRequestLogsTable;
  zv_rate_limit_configs: ZvRateLimitConfigsTable;
  zv_pitr_config: ZvPitrConfigTable;
  zv_pitr_restore_points: ZvPitrRestorePointsTable;
  zv_saved_queries: ZvSavedQueriesTable;
  zv_validation_rules: ZvValidationRulesTable;
  zv_dashboards: ZvDashboardsTable;
  zv_panels: ZvPanelsTable;
  zv_doc_templates: ZvDocTemplatesTable;
  zv_schema_branches: ZvSchemaBranchesTable;
  zv_record_comments: ZvRecordCommentsTable;
  zv_mail_accounts: ZvMailAccountsTable;
  zv_mail_folders: ZvMailFoldersTable;
  zv_mail_messages: ZvMailMessagesTable;
  zv_mail_attachments: ZvMailAttachmentsTable;
  zv_mail_identities: ZvMailIdentitiesTable;
  zv_mail_signatures: ZvMailSignaturesTable;
  zv_mail_drafts: ZvMailDraftsTable;
  zv_mail_filters: ZvMailFiltersTable;
  zv_mail_contacts: ZvMailContactsTable;
  zv_mail_pgp_keys: ZvMailPgpKeysTable;
  // Data/portal (prefix zvd_)
  zvd_collections: ZvdCollectionsTable;
  zvd_relations: ZvdRelationsTable;
  zvd_permissions: ZvdPermissionsTable;
  zvd_column_permissions: ZvdColumnPermissionsTable;
  zv_field_permits: ZvFieldPermitsTable;
  zvd_dashboard_shares: ZvdDashboardSharesTable;
  zvd_panel_cache: ZvdPanelCacheTable;
  zvd_insight_saved_queries: ZvdInsightSavedQueriesTable;
  zvd_dashboard_subscriptions: ZvdDashboardSubscriptionsTable;
  zvd_webhooks: ZvdWebhooksTable;
  zvd_webhook_deliveries: ZvdWebhookDeliveriesTable;
  // Portal old (renamed in 001_initial.sql, section `from 061_push_tokens.sql`;
  // kept for transition)
  zvd_portal_theme: ZvdPortalThemeTable;
  zvd_portal_pages: ZvdPortalPagesTable;
  zvd_portal_sections: ZvdPortalSectionsTable;
  zvd_collection_views: ZvdCollectionViewsTable;
  // Portal new — Zones / Pages / Views
}

// ─────────────────────────────────────────────────────────────────────────────
// Convenience types (Selectable / Insertable / Updateable)
// ─────────────────────────────────────────────────────────────────────────────

export type ZvdCollectionRow = Selectable<ZvdCollectionsTable>;
export type NewZvdCollection = Insertable<ZvdCollectionsTable>;
export type ZvdCollectionUpdate = Updateable<ZvdCollectionsTable>;

export type ZvApiKeyRow = Selectable<ZvApiKeysTable>;
export type NewZvApiKey = Insertable<ZvApiKeysTable>;
