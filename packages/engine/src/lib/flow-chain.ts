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

/** Read by the statement that looks for the flows a write starts (`triggeredFlows`). */
export const flowChainSetting = sql<string | null>`current_setting('zveltio.flow_chain', true)`;

/** A pooled connection that carried a chain before answers `''`, a new one NULL. */
export const parseFlowChain = (value: string | null | undefined): string[] =>
  value ? value.split(',') : [];

export async function readFlowChain(trx: Database): Promise<string[]> {
  const r = await sql<{ chain: string | null }>`SELECT ${flowChainSetting} AS chain`.execute(trx);
  return parseFlowChain(r.rows[0]?.chain);
}

/** Until `trx` ends. */
export async function publishFlowChain(trx: Database, chain: readonly string[]): Promise<void> {
  await sql`SELECT set_config('zveltio.flow_chain', ${chain.join(',')}, true)`.execute(trx);
}
