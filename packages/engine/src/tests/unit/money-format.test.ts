/**
 * A database in a Romanian or a German locale reads the amount 1250.5 as 12505.
 * The boot moves it to a format the engine writes (`db/money-format.ts`).
 */
import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import type { Database } from '../../db/index.js';
import { ensureMoneyFormat } from '../../db/money-format.js';
import { CannedDb } from './fixtures/canned-db.js';

const RIGHT = '$1,250.50';
const WRONG = 'Lei 12.505,00';

/** A database that prints the amount as `reads` say, one after the other. */
function canned(reads: string[], moneyColumns = 0): CannedDb {
  const db = new CannedDb();
  let n = 0;
  db.when(/::money::text/i, () => [{ v: reads[Math.min(n++, reads.length - 1)] }]);
  db.when(/ALTER DATABASE/i, []);
  db.when(/pg_attribute/i, [{ n: moneyColumns }]);
  return db;
}

let recycled = 0;
const run = (db: CannedDb) =>
  ensureMoneyFormat(db.kysely as unknown as Database, async () => {
    recycled++;
  });

const warn = spyOn(console, 'warn').mockImplementation(() => {});
const log = spyOn(console, 'log').mockImplementation(() => {});
afterEach(() => {
  recycled = 0;
  warn.mockClear();
  log.mockClear();
});

describe('ensureMoneyFormat', () => {
  it('changes nothing in a database that reads the amount', async () => {
    const db = canned([RIGHT]);
    await run(db);
    expect(db.executed(/ALTER DATABASE/i)).toEqual([]);
    expect(recycled).toBe(0);
  });

  it('sets lc_monetary and opens new connections, which read it', async () => {
    const db = canned([WRONG, RIGHT], 1);
    await run(db);
    expect(db.executed(/SET lc_monetary TO %L', current_database\(\), 'C'/i)).toHaveLength(1);
    expect(recycled).toBe(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it('refuses to boot over a money column it could not correct', async () => {
    const db = canned([WRONG], 1);
    db.fail(/ALTER DATABASE/i, new Error('must be owner of database zveltio'));
    await expect(run(db)).rejects.toThrow('must be owner of database zveltio');
  });

  it('only warns when no money column exists', async () => {
    const db = canned([WRONG], 0);
    await run(db);
    expect(String(warn.mock.calls[0]?.[0])).toContain('ALTER ROLE <role> RESET lc_monetary');
  });
});
