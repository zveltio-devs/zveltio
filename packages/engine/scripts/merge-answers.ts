/**
 * Adds what `ANSWERS=record` runs saw to `src/routes/api-answers.json`. With
 * `TEST_DATABASE_URL` it also asks that database which columns may be null: a
 * row no test ever saw empty, or never saw filled, is described wrongly by what was seen.
 */
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { SQL } from 'bun';
import {
  type Answers,
  fillFromTables,
  mergeAnswers,
  openPlaces,
  type Tables,
} from '../src/testing/answer-shapes.js';
import { RECORDED_DIR } from '../src/testing/answer-watch.js';

const FILE = join(import.meta.dir, '../src/routes/api-answers.json');
const file = Bun.file(FILE);
let answers: Answers = (await file.exists()) ? await file.json() : {};
const recorded = existsSync(RECORDED_DIR) ? readdirSync(RECORDED_DIR) : [];
for (const f of recorded)
  answers = mergeAnswers(answers, JSON.parse(readFileSync(join(RECORDED_DIR, f), 'utf8')));
for (const [op, byStatus] of Object.entries(answers))
  for (const [status, shape] of Object.entries(byStatus)) byStatus[status] = openPlaces(shape, op);
if (process.env.TEST_DATABASE_URL) {
  const db = new SQL(process.env.TEST_DATABASE_URL, { max: 1 });
  const tables: Tables = {};
  for (const c of await db`
    SELECT table_name, column_name, data_type, is_nullable = 'YES' AS nullable
    FROM information_schema.columns
    WHERE table_schema = 'public' AND (table_name LIKE 'zv\\_%' OR table_name LIKE 'zvd\\_%'
          OR table_name IN ('user', 'session', 'account'))`) {
    tables[c.table_name] ??= {};
    tables[c.table_name]![c.column_name] = { type: c.data_type, nullable: c.nullable };
  }
  await db.close();
  for (const byStatus of Object.values(answers))
    for (const shape of Object.values(byStatus)) fillFromTables(shape, tables);
}
await Bun.write(FILE, `${JSON.stringify(answers, null, 1)}\n`);
rmSync(RECORDED_DIR, { recursive: true, force: true });
console.log(
  `✓ ${recorded.length} recording(s); ${Object.keys(answers).length} operations described`,
);
