import { sql } from 'kysely';
import type { Database } from '../db/index.js';

/**
 * The flows that led to a write (ADR 0094 decision 6), carried by its transaction
 * as `zveltio.flow_chain`: a flow in it is not started again by that write, so a
 * flow never starts itself, directly or through another. A setting and not an
 * async store, since an action runs in a worker and an extension job in another
 * process, and both write through the engine on a transaction of the engine's.
 */

/** How many flows may start one another; the next is a failed run that says so. */
export const MAX_FLOW_CHAIN = 5;

/** A pooled connection that carried a chain before answers `''`, a new one NULL. */
export const parseFlowChain = (value: string | null | undefined): string[] =>
  value ? value.split(',') : [];

export async function readFlowChain(trx: Database): Promise<string[]> {
  const r = await sql<{
    chain: string | null;
  }>`SELECT current_setting('zveltio.flow_chain', true) AS chain`.execute(trx);
  return parseFlowChain(r.rows[0]?.chain);
}

/** Until `trx` ends. */
export async function publishFlowChain(trx: Database, chain: readonly string[]): Promise<void> {
  await sql`SELECT set_config('zveltio.flow_chain', ${chain.join(',')}, true)`.execute(trx);
}

/**
 * In a chain: a public route's job wrote first, so a stranger's words may be in
 * every record the chain goes on with (ADR 0102 decision 5). No flow has this id.
 */
export const PUBLIC_ORIGIN = 'public';

export const startedByStranger = (chain: readonly string[]): boolean =>
  chain.includes(PUBLIC_ORIGIN);

/**
 * The records a run that a stranger set off may link whoever may read them, by
 * the transaction it writes on: what it created, what started it (`<collection>:<id>`).
 */
const strangersRuns = new WeakMap<Database, Set<string>>();

export const markStrangersRun = (trx: Database, linkable: Set<string>): void =>
  void strangersRuns.set(trx, linkable);

/** Undefined: `trx` is no such run's. */
export const strangersRunOf = (trx: Database | undefined): Set<string> | undefined =>
  trx && strangersRuns.get(trx);

/**
 * What a run hands on to the job or the flow it starts.
 * ponytail: the last 100, since each event carries them; a later flow that links
 * an older one asks for the field's permit.
 */
export const handedOn = (linkable: ReadonlySet<string>): string[] => [...linkable].slice(-100);
