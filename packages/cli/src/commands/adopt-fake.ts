import type { Call } from './adopt-data.js';

/**
 * `POST /api/data` over a test's own fake of the bulk routes: each operation is
 * sent to `call` as the bulk insert it stands for, its `$ref`s resolved.
 */
export const withOperations =
  (call: Call): Call =>
  async (method, path, body, tenant) => {
    if (method !== 'POST' || path !== '/api/data') return call(method, path, body, tenant);
    const { operations } = body as {
      operations: { collection: string; records: Record<string, unknown>[]; as?: string }[];
    };
    const made = new Map<string, { id: string }[]>();
    const results: { status: number; records: { id: string }[] }[] = [];
    for (const [n, op] of operations.entries()) {
      const records = op.records.map((r) =>
        Object.fromEntries(
          Object.entries(r).map(([k, v]) => {
            const ref = v as { $ref?: string; index: number } | null;
            return [k, ref?.$ref ? made.get(ref.$ref)![ref.index]!.id : v];
          }),
        ),
      );
      const r = await call('POST', `/api/data/${op.collection}/bulk`, { records }, tenant);
      if (r.status !== 201) {
        const errors = r.json?.errors?.map((e) => ({
          ...e,
          pointer: `/operations/${n}${e.pointer}`,
        }));
        return { ...r, json: { ...r.json, ...(errors ? { errors } : {}) } };
      }
      const ids = r.json!.records!.length
        ? r.json!.records!
        : records.map((_, i) => ({ id: `km${i}` }));
      if (op.as) made.set(op.as, ids);
      results.push({ status: 201, records: ids });
    }
    const json = { results };
    return { status: 200, json, text: JSON.stringify(json) };
  };
