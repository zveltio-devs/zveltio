/**
 * Every read path goes through `readScope` (lib/data/read-scope.ts).
 *
 * The four mechanisms it bundles — row policies, extension query alters,
 * entity access and column permissions — were called one by one by each read
 * path, and each new path forgot one (#723, #724). This pins where they may
 * still be called directly, and how often: a new direct call anywhere, even in
 * a file already listed, fails here and has to say why it is not a read.
 */
import { describe, expect, it } from 'bun:test';
import { join } from 'node:path';

const SRC = join(import.meta.dir, '..', '..');
const CALL = /getRlsFilters\(|\.applyAll\(|\.isAllowed\(|getColumnAccess\(|\.restricts\(/g;

/** Direct calls allowed per file, and why. */
const ALLOWED: Record<string, number> = {
  // The gate itself, and its role-principal twin for outbound payloads (ADR 0004).
  'lib/data/read-scope.ts': 6,
  // Writes: PUT/PATCH/DELETE before-row checks (`update`/`delete`, managed and
  // virtual) and the writable-column checks. The GET handler goes through the gate.
  // Plus each write's own row rules, which the read exemption does not lift (ADR 0037).
  'lib/data/handlers/single.ts': 18,
  'lib/data/expand.ts': 1,
  'lib/data/handlers/bulk.ts': 10,
  // A write: whether its writer may be told that a link is the one the before-row
  // holds. Row rules and alters already chose that row; the targets go through the gate.
  'lib/data/link-targets.ts': 1,
  // Handed to extensions as `ctx.internals`, which make their own reads.
  'lib/extensions/internals.ts': 2,
  // Push: writes, with REST's before-row checks for update/delete (query
  // alters, entity access; #2083). Pull goes through the gate.
  'routes/sync.ts': 4,
  // `?expand=` with no request identity (internal callers): columns by role.
};

describe('read gate', () => {
  it('the row/column mechanisms are called directly only where listed', async () => {
    const found: Record<string, number> = {};
    for await (const file of new Bun.Glob('**/*.ts').scan({ cwd: SRC })) {
      // Where the mechanisms are defined, and the tests.
      if (file.startsWith('tests/') || file.startsWith('lib/tenancy/')) continue;
      if (file === 'lib/data/query-alter.ts') continue;
      const n = (await Bun.file(join(SRC, file)).text()).match(CALL)?.length ?? 0;
      if (n > 0) found[file] = n;
    }
    expect(found).toEqual(ALLOWED);
  });
});
