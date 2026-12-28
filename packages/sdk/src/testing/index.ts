/**
 * Tests for an extension without an engine: `testHost` is the `host` an action
 * or a job is called with, over records kept in memory. `docs/extensions/
 * developer-guide.md` has the walk-through; a test against a real engine and
 * PostgreSQL is the extension installed on an engine you run (`zveltio local`).
 */
export {
  testHost,
  TestDataRefusal,
  type TestExtension,
  type TestFiles,
  type TestHost,
  type TestHostOptions,
  type TestRow,
} from './host.js';
