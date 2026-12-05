import { describe, expect, it } from 'bun:test';
import { parseEngineRole } from '../../lib/runtime/role.js';

describe('parseEngineRole', () => {
  it('defaults to all', () => {
    expect(parseEngineRole(undefined)).toBe('all');
    expect(parseEngineRole('')).toBe('all');
    expect(parseEngineRole('  ')).toBe('all');
  });
  it('accepts the three roles', () => {
    for (const r of ['all', 'api', 'worker'] as const) expect(parseEngineRole(r)).toBe(r);
  });
  it('refuses anything else', () => {
    for (const bad of ['API', 'workers', 'none', 'api,worker'])
      expect(() => parseEngineRole(bad)).toThrow(/ZVELTIO_ROLE/);
  });
});
