import { describe, expect, it } from 'vitest';
import { emptyDraft, isStored, type QueryConfig, toConfig, toDraft } from './saved-query.js';

const config = (over: Partial<QueryConfig> = {}): QueryConfig => ({
  filters: [],
  filter_mode: 'AND',
  columns: [],
  sorts: [],
  limit: 50,
  ...over,
});

describe('a saved query and its form', () => {
  it('names operators as the API does, and reads them back', () => {
    const draft = {
      ...emptyDraft(),
      filter: {
        any: true,
        rows: [
          { field: 'status', op: 'eq' as const, value: 'open' },
          { field: 'due', op: 'is_null' as const, value: '' },
        ],
      },
    };
    const saved = toConfig(draft);
    expect(saved.filters).toEqual([
      { field: 'status', operator: 'equals', value: 'open' },
      { field: 'due', operator: 'is_null' },
    ]);
    expect(saved.filter_mode).toBe('OR');
    expect(toDraft(saved)).toEqual(draft);
  });

  it('leaves out a condition still waiting for its value and a sort with no field', () => {
    const saved = toConfig({
      ...emptyDraft(),
      filter: { any: false, rows: [{ field: 'status', op: 'eq', value: '' }] },
      sorts: [{ field: '', direction: 'asc' }],
    });
    expect(saved).toEqual(config());
  });

  it('does not open for editing what the form cannot hold', () => {
    expect(
      toDraft(config({ filters: [{ field: 'n', operator: 'between', value: [1, 2] }] })),
    ).toBeNull();
    expect(
      toDraft(config({ filters: [{ field: 'n', operator: 'equals', value: 1, group: 'g' }] })),
    ).toBeNull();
  });

  it('offers only fields the table stores', () => {
    expect(['text', 'm2o', 'm2m', 'computed'].filter((type) => isStored({ type }))).toEqual([
      'text',
      'm2o',
      'computed',
    ]);
  });
});
