// ADR 0012 amendment 2: a field named with the operator prefix is the
// operator's, so `zveltio extension validate` refuses a declared collection
// file that names one — before the engine refuses it at load.
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { OPERATOR_FIELD_PREFIX } from '@zveltio/sdk/extension';
import { checkCollectionFiles, checkOperatorFieldNames } from './extension-validate.js';

const dir = mkdtempSync(join(tmpdir(), 'zv-opfield-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const ship = (name: string, file: unknown) => {
  mkdirSync(join(dir, 'schema/collections'), { recursive: true });
  writeFileSync(join(dir, `schema/collections/${name}.json`), JSON.stringify(file));
};

describe('checkOperatorFieldNames', () => {
  it('refuses a declared field or relation key with the operator prefix', () => {
    const bad = `${OPERATOR_FIELD_PREFIX}bad`;
    ship('tasks', { name: 'tasks', fields: [{ name: 'title', type: 'text' }, { name: bad }] });
    ship('notes', { name: 'notes', relations: [{ field: 'items', targetField: bad }] });
    const out = checkOperatorFieldNames(dir, { collections: ['tasks', 'notes', 'missing'] });
    expect(out.map((e) => [e.code, e.file])).toEqual([
      ['COLLECTION_OPERATOR_FIELD', 'schema/collections/tasks.json'],
      ['COLLECTION_OPERATOR_FIELD', 'schema/collections/notes.json'],
    ]);
  });

  it('passes the extension its own names', () => {
    ship('plain', { name: 'plain', fields: [{ name: 'my', type: 'text' }] });
    expect(checkOperatorFieldNames(dir, { collections: ['plain'] })).toEqual([]);
  });
});

describe('checkCollectionFiles', () => {
  it('refuses a rule the engine does not know, and accepts what only an extension may say', () => {
    const field = { name: 'code', type: 'text' };
    ship('rules', {
      name: 'rules',
      writtenBy: 'actions',
      defaultGrants: false,
      fields: [field],
      validation: [{ field: 'code', message: 'No', rule: 'regex', config: { pattern: '^a' } }],
    });
    ship('fine', {
      name: 'fine',
      writtenBy: 'actions',
      fields: [{ ...field, writtenBy: 'actions' }],
    });
    ship('typo', {
      name: 'typo',
      fields: [{ ...field, requierd: true }],
      validation: [
        { field: 'code', message: 'No', rule: 'custom', config: { expression: 'value != ""' } },
      ],
    });
    const typo = checkCollectionFiles(dir, { collections: ['typo'] });
    expect(typo.map((e) => [e.severity, e.message])).toEqual([
      [undefined, 'typo.code: the engine does not read requierd'],
    ]);
    const out = checkCollectionFiles(dir, { collections: ['rules', 'fine', 'absent'] });
    expect(out.map((e) => e.file)).toEqual(['schema/collections/rules.json']);
    expect(out[0]?.message).toContain('There is no rule "regex"');
  });

  it('refuses what only the instance may say, as the engine does at load', () => {
    const fields = [{ name: 'code', type: 'text' }];
    const own = { role: 'tenant_member', field: 'created_by', op: 'eq', value: 'user_id' };
    ship('mine', { name: 'mine', fields, rowRules: [own] });
    ship('theirs', {
      name: 'theirs',
      readReach: 'tree',
      fields,
      rowRules: [{ ...own, field: 'code', op: 'neq', value: 'static:x' }],
      fieldPermits: [{ field: 'code', permit: 'link_unreadable' }],
      relations: [{ name: 'r', type: 'o2m', field: 'kids', target: 'elsewhere' }],
    });
    expect(checkCollectionFiles(dir, { collections: ['mine'] })).toEqual([]);
    const out = checkCollectionFiles(dir, { collections: ['theirs'] }).map((e) => e.message);
    for (const named of [
      'readReach is the instance',
      'fieldPermits is the instance',
      'row rule tenant_member: code neq static:x',
      'would add a column to elsewhere',
    ]) {
      expect(out.some((m) => m.includes(named))).toBe(true);
    }
  });
});
