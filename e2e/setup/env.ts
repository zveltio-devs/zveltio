/**
 * Values shared by the boot script and the specs.
 *
 * Deliberately free of Bun-specific APIs. `boot.ts` runs under Bun and uses
 * `import.meta.dir`, `Bun.spawn` and friends; the specs run under Playwright's
 * own loader, which cannot parse those. Importing the boot script from a spec
 * failed with "Cannot use 'import.meta' outside a module" and reported it as
 * "No tests found", which is a confusing way to learn about a module boundary.
 */

import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PORT = process.env.E2E_PORT ?? '3399';
const DB_NAME = process.env.E2E_DB ?? 'zveltio_e2e';
const PG_ADMIN = process.env.E2E_PG_ADMIN ?? 'postgres://postgres:postgres@localhost:5432/postgres';

export const E2E = {
  port: PORT,
  // A name, not an IP address: a browser makes no passkey for an address.
  baseURL: process.env.E2E_BASE_URL ?? `http://localhost:${PORT}`,
  dbName: DB_NAME,
  pgAdminUrl: PG_ADMIN,
  dbUrl: PG_ADMIN.replace(/\/[^/]*$/, `/${DB_NAME}`),
  /**
   * The account `boot.ts` creates with `create-god`. Every journey that needs
   * an authenticated administrator signs in as this one; nothing seeds users
   * through SQL, so what the suite exercises is the same path an operator uses.
   */
  admin: { email: 'e2e-admin@test.invalid', password: 'E2ePassw0rd!' },
  /**
   * The admin's soft passkey (engine testing/step-up.ts), enrolled by the first
   * client that opens a configuration window and reused by the rest; a fresh
   * database enrolls a new one over it.
   */
  adminPasskeyFile: join(tmpdir(), `zveltio-e2e-${PORT}-admin-passkey.json`),
} as const;
