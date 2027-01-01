// `zveltio schema validate` checks a schema directory with no engine: a real
// `schema pull` (test-fixtures/schema-pull, written by the engine's export in
// the schema-acceptance harness) passes, and the same directory with faults
// planted in it fails with every fault listed.
import { afterAll, describe, expect, it, spyOn } from 'bun:test';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { schemaValidateCommand } from './schema.js';

const PULL = join(import.meta.dir, '../test-fixtures/schema-pull');
const base = mkdtempSync(join(tmpdir(), 'zv-validate-'));
afterAll(() => rmSync(base, { recursive: true, force: true }));

function validate(dir: string) {
  const out: string[] = [];
  const exit = spyOn(process, 'exit').mockImplementation(((code: number) => {
    throw new Error(`exit ${code}`);
  }) as never);
  const err = spyOn(console, 'error').mockImplementation((m: string) => void out.push(m));
  const log = spyOn(console, 'log').mockImplementation((m: string) => void out.push(m));
  try {
    schemaValidateCommand(dir);
    return { code: 0, out };
  } catch (e) {
    return { code: Number((e as Error).message.replace('exit ', '')), out };
  } finally {
    exit.mockRestore();
    err.mockRestore();
    log.mockRestore();
  }
}

describe('zveltio schema validate', () => {
  it('passes a directory `schema pull` wrote', () => {
    const { code, out } = validate(PULL);
    expect(code).toBe(0);
    expect(out.filter((l) => l.startsWith('error'))).toEqual([]);
  });

  it('fails a directory with planted faults, listing each with its file', () => {
    const dir = join(base, 'bad');
    cpSync(PULL, dir, { recursive: true });
    const edit = (path: string, change: (f: Record<string, any>) => void) => {
      const f = JSON.parse(readFileSync(join(dir, path), 'utf8'));
      change(f);
      writeFileSync(join(dir, path), JSON.stringify(f));
    };
    edit('collections/acc_post.json', (f) => {
      f.rowRules[0].value = '$user.id';
      f.fields.push({ name: 'tenant_id', type: 'uuid' });
    });
    edit('collections/acc_tag.json', (f) => {
      const rule = { field: f.fields[0].name, rule: 'custom', message: 'No' };
      f.validation = [
        { ...rule, config: { expression: 'value != "x" and true' } },
        { ...rule, config: { expression: 'value != "x"' } },
      ];
    });
    edit('collections/acc_tag.json', (f) => {
      f.fields[0].name = 'Label';
    });
    edit('roles.json', (f) => {
      f.roles[0].name = 'Acc Role';
    });
    const { code, out } = validate(dir);
    expect(code).toBe(1);
    const errors = out.filter((l) => l.startsWith('error'));
    expect(errors).toHaveLength(4);
    expect(errors.join('\n')).toContain('could not be parsed as CEL');
    expect(errors.join('\n')).toContain('collections/acc_post.json: ');
    expect(errors.join('\n')).toContain('value source "$user.id" is not known');
    expect(errors.join('\n')).toContain('"tenant_id" is a system column');
    expect(errors.join('\n')).toContain('collections/acc_tag.json: ');
    // a role name apply would not create is a warning: an instance may already have it
    expect(out.find((l) => l.startsWith('warning'))).toContain('roles.json: role Acc Role');
  });

  it('fails a directory that does not exist', () => {
    expect(validate(join(base, 'none')).code).toBe(1);
  });
});
