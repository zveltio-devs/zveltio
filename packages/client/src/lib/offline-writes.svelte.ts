/**
 * Writes of the workspace's screens when the engine cannot be reached (ADR 0006
 * §6). One record written through the data API is kept in the local store and
 * sent when the engine answers again; until then the screens show it over what
 * the engine said last. A batch, a file and an extension's action need the engine.
 */
import { generateUUID, type WaitingWrite } from '@zveltio/sdk';
import { releaseUnit, holdUnit } from '#lib/tenant.js';
import { sync } from '#lib/zveltio.js';

type Row = Record<string, unknown> & { id: string };

/** What waits to be sent, for the banner and the reads below. */
export const waiting = $state<{ writes: WaitingWrite[] }>({ writes: [] });

/** Virtual collections: their records live in another system, which no queue reaches. */
let virtual = new Set<string>();
export function knowCollections(list: { name: string; source_type?: string }[]): void {
  virtual = new Set(list.filter((c) => c.source_type === 'virtual').map((c) => c.name));
}

/** Read the queue again. */
export async function readWaiting(): Promise<WaitingWrite[]> {
  try {
    waiting.writes = await sync.waiting();
    if (waiting.writes.length === 0) releaseUnit();
  } catch {
    // The store is not open: a public page, or a browser that refuses storage.
  }
  return waiting.writes;
}

/** `/api/data/<collection>[/<id>]`, the address of records and of nothing else. */
function recordPath(
  path: string,
): { collection: string; id?: string; query: URLSearchParams } | null {
  const [, name, id, query] =
    /^\/api\/data\/([^/?#]+)(?:\/([^/?#]+))?(?:\?(.*))?$/.exec(path) ?? [];
  // A dot segment is no id: the client refuses it, and that is no lost connection.
  if (!name || id === 'bulk' || id === 'aggregate' || /^\.{1,2}$/.test(id ?? '')) return null;
  const collection = decodeURIComponent(name);
  if (virtual.has(collection)) return null;
  return {
    collection,
    ...(id ? { id: decodeURIComponent(id) } : {}),
    query: new URLSearchParams(query ?? ''),
  };
}

const waitsFor = (collection: string, id?: string) =>
  waiting.writes.find((w) => w.collection === collection && w.id === id);

const OPERATION = { POST: 'create', PATCH: 'update', DELETE: 'delete' } as const;

/**
 * Send a write, or keep it when no answer comes. A new record is given its id
 * here: the same one is sent again later, so a create whose answer was lost is
 * not made twice. What is written over a kept write is kept too, in its order.
 */
export async function write<T>(
  method: keyof typeof OPERATION,
  path: string,
  body: unknown,
  send: (path: string) => Promise<T>,
): Promise<T> {
  const at = recordPath(path);
  const operation = OPERATION[method];
  const fields = (body ?? {}) as Record<string, unknown>;
  // A condition is for the engine to judge, on the row as it is then.
  if (!at || at.query.size > 0 || !at.id !== (operation === 'create') || 'expect' in fields)
    return send(path);
  const id = at.id ?? generateUUID();
  let mayHaveLanded = false;
  if (!waitsFor(at.collection, id)) {
    try {
      return await send(operation === 'create' ? `${path}?id=${id}` : path);
    } catch (err) {
      // What `fetch` throws when there is no answer; a refusal is an answer.
      if (!(err instanceof TypeError)) throw err;
      mayHaveLanded = true;
    }
  }
  const { id: _, ...data } = { ...fields };
  holdUnit();
  await sync.keep({ collection: at.collection, id, operation, data, mayHaveLanded });
  await readWaiting();
  return { ...data, id } as T;
}

/** A row with what waits for it. A link changed here is shown by its id: its name is not known. */
function changed(row: Row, data: Record<string, unknown>): Row {
  const out: Row = { ...row, ...data, id: row.id };
  for (const field of Object.keys(data)) delete out[`${field}_expanded`];
  return out;
}

/** Parameters that choose no rows: with any other, only the engine can say whether a new record belongs. */
const NO_CHOICE = new Set(['page', 'limit', 'expand', 'sort', 'order', 'fields']);

/** A read of records, with what waits to be sent laid over the answer. */
export async function read<T>(path: string, ask: () => Promise<T>): Promise<T> {
  const at = waiting.writes.length > 0 ? recordPath(path) : null;
  const writes = waiting.writes.filter((w) => w.collection === at?.collection);
  if (!at || writes.length === 0) return ask();
  if (at.id) {
    const own = writes.find((w) => w.id === at.id);
    if (own?.operation === 'create') return { ...own.data, id: own.id } as T;
    const answer = await ask();
    return own?.operation === 'update' ? (changed(answer as Row, own.data) as T) : answer;
  }
  const answer = await ask();
  const { records } = (answer ?? {}) as { records?: Row[] };
  if (!Array.isArray(records)) return answer;
  const first = Number(at.query.get('page') ?? 1) <= 1;
  const all = [...at.query.keys()].every((k) => NO_CHOICE.has(k));
  const made = writes.filter(
    (w) => w.operation === 'create' && first && all && !records.some((r) => r.id === w.id),
  );
  return {
    ...answer,
    records: [
      ...made.map((w) => ({ ...w.data, id: w.id })),
      ...records.flatMap((r) => {
        const own = writes.find((w) => w.id === r.id);
        if (own?.operation === 'delete') return [];
        return [own ? changed(r, own.data) : r];
      }),
    ],
  };
}

/** Ask before what waits is lost: on signing out, on another unit, on giving one up. */
export async function mayLose(ask: (count: number) => boolean): Promise<boolean> {
  await sync.syncNow().catch(() => {});
  const { length } = await readWaiting();
  return length === 0 || ask(length);
}
