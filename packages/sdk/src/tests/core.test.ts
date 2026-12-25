import { describe, expect, it } from 'bun:test';
import type { ZveltioClient } from '../client.js';
import { createRecord, fetchCollection, fetchRecord, updateRecord } from '../core.js';

// What `/api/data` answers: a list in an envelope, a record as itself.
const row = { id: '1', data: { a: 1 }, record: 'R-7' };
const client = {
  collection: () => ({
    list: async () => ({ records: [row], pagination: { page: 1, limit: 20 } }),
    get: async () => row,
    create: async () => row,
    update: async () => row,
  }),
} as unknown as ZveltioClient;

describe('the calls under the React hooks and the Vue composables', () => {
  it('answer the record, not its field named `data` or `record`', async () => {
    expect(await fetchRecord(client, 'forms', '1')).toEqual(row);
    expect(await createRecord(client, 'forms', {})).toEqual(row);
    expect(await updateRecord(client, 'forms', '1', {})).toEqual(row);
    expect(await fetchCollection(client, 'forms')).toEqual([row]);
  });
});
