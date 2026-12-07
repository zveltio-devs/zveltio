/**
 * CollectionSchema — remaining snake_case aliases (ddl-manager.ts).
 */

import { describe, expect, it } from 'bun:test';
import { CollectionSchema } from '../../lib/data/index.js';

const TEXT = { name: 'title', type: 'text', required: true, unique: false, indexed: false };

describe('CollectionSchema snake_case aliases', () => {
  it('normalizes route_group, is_permissioned, and schema_locked', () => {
    const parsed = CollectionSchema.parse({
      name: 'docs',
      route_group: 'public',
      is_permissioned: false,
      is_managed: true,
      is_system: false,
      schema_locked: true,
      fields: [TEXT],
    });
    expect(parsed.routeGroup).toBe('public');
    expect(parsed.isPermissioned).toBe(false);
    expect(parsed.isManaged).toBe(true);
    expect(parsed.isSystem).toBe(false);
    expect(parsed.schemaLocked).toBe(true);
  });

  it('refuses is_managed / isManaged false: the unmanaged mode is gone (ADR 0054)', () => {
    for (const ask of [{ is_managed: false }, { isManaged: false }]) {
      const r = CollectionSchema.safeParse({ name: 'docs', fields: [TEXT], ...ask });
      expect(r.success).toBe(false);
      expect(JSON.stringify(r.error?.issues)).toContain('zveltio adopt');
    }
  });
});
