/**
 * DDLManager.previewCollection — computed field (ddl-manager.ts).
 */

import { beforeEach, describe, expect, it } from 'bun:test';
import { registerCoreFieldTypes } from '../../field-types/index.js';
import { DDLManager, fieldTypeRegistry } from '../../lib/data/index.js';

registerCoreFieldTypes(fieldTypeRegistry);

beforeEach(() => {
  DDLManager.invalidateCache();
});

describe('DDLManager.previewCollection — computed fields', () => {
  it('writes a computed field as a generated column (ADR 0089)', async () => {
    const { sql: stmts } = await DDLManager.previewCollection({
      name: 'ledger',
      fields: [
        { name: 'amount', type: 'number', required: true, unique: false, indexed: false },
        {
          name: 'total',
          type: 'computed',
          options: { expression: 'amount * 2' },
          required: false,
          unique: false,
          indexed: false,
        },
      ],
    } as never);
    const create = stmts.find((s) => s.includes('CREATE TABLE'));
    expect(create).toBeDefined();
    expect(create!).toContain('"amount"');
    expect(create!).toContain(
      '"total" NUMERIC GENERATED ALWAYS AS ((("amount"::numeric * (2)::numeric))::numeric) STORED',
    );
  });
});
