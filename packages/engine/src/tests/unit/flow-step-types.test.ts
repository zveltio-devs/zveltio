import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import type { ZvFlowStepsTable as HandTyped } from '../../db/schema.js';
import type { ZvFlowStepsTable } from '../../db/schema.generated.js';
import {
  EXECUTABLE_STEP_TYPES,
  type ExecutableStepType,
  REMOVED_STEP_TYPES,
} from '../../lib/flows/flow-executor.js';

/**
 * C-6 — the Studio offered six flow step types and the executor implemented
 * three of them. The other three, including `condition`, hit a `default` arm
 * that returned the previous step's output and reported success.
 *
 * A flow reading "when an invoice is created → if total > 10,000 → create an
 * approval" therefore ran green and did nothing. Not a crash, not a warning:
 * a successful run, recorded as such, forever.
 *
 * What let the two drift apart is that nothing compared them. The list the
 * route validates against and the list the switch implements were written in
 * different files by different hands, and `type: z.string().min(1)` meant the
 * route had no opinion at all. So this reads the switch's own source and
 * asserts the exported list matches it — the constant cannot rot without the
 * test noticing, which is the property that was missing.
 */
describe('flow step types', () => {
  /** Every `case '<type>':` in the executor's switch, read from the source. */
  function casesInExecutor(): string[] {
    const src = readFileSync(new URL('../../lib/flows/flow-executor.ts', import.meta.url), 'utf8');
    // Only the switch arms, which are indented inside `executeStep`. The
    // exported constant lists the same strings and must not count as evidence
    // for itself.
    const body = src.slice(src.indexOf('switch (step.type)'));
    return [...body.matchAll(/^\s+case '([a-z_]+)':/gm)].map((m) => m[1]!);
  }

  it('the exported list is exactly what the switch implements', () => {
    const declared: string[] = [...EXECUTABLE_STEP_TYPES];
    expect(declared.sort()).toEqual(casesInExecutor().sort());
  });

  // The CHECK on zv_flow_steps.type is the third list. schema.generated.ts is
  // derived from the migrations (the Type Check job fails when it is stale),
  // so this compiles only while the CHECK admits exactly what the switch runs:
  // a type admitted but not run is a stored flow that fails every run, and a
  // type run but not admitted is a case no flow can reach.
  it('the zv_flow_steps.type CHECK admits exactly the executable types', () => {
    type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
    const same: Same<ZvFlowStepsTable['type'], ExecutableStepType> = true;
    // And the hand-written schema.ts the engine queries through: it admitted
    // `transform` and `delay`, which the CHECK has refused since the 062 baseline.
    const handTyped: Same<HandTyped['type'], ExecutableStepType> = true;
    expect([same, handTyped]).toEqual([true, true]);
  });

  // Schemas exist for these and no code runs them. `create_record` and
  // `update_record` left this list with ADR 0094. If one of these ever appears in
  // the switch, this test should be updated in the same commit that implements it.
  it.each(['transform', 'delay', 'loop', 'send_sms'])('does not claim to implement %s', (type) => {
    expect(EXECUTABLE_STEP_TYPES as readonly string[]).not.toContain(type);
  });

  it('still implements the ones flows depend on', () => {
    for (const type of ['run_script', 'send_email', 'webhook', 'export_collection']) {
      expect(EXECUTABLE_STEP_TYPES as readonly string[]).toContain(type);
    }
  });

  // ADR 0058 (DR-05): no caller-written SQL runs in the engine.
  it('runs no removed type, and names each one it refuses', () => {
    for (const type of REMOVED_STEP_TYPES.keys()) {
      expect(EXECUTABLE_STEP_TYPES as readonly string[]).not.toContain(type);
      expect(casesInExecutor()).not.toContain(type);
    }
    expect([...REMOVED_STEP_TYPES.keys()]).toContain('query_db');
  });
});
