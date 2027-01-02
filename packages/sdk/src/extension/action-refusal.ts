/**
 * How an action says no to its caller: a business rule refused the request
 * ("this invoice is already cancelled"), as opposed to the action failing.
 *
 * Any other throw answers 500. A thrown `ActionRefusal` answers its own 4xx
 * status and `code`, and still rolls back what the action wrote before it.
 *
 * The engine recognises it by a registered symbol, not by `instanceof`: each
 * extension bundles its own copy of this SDK, so its class is never the
 * engine's.
 */
export const ACTION_REFUSAL: unique symbol = Symbol.for('zveltio.extension.action-refusal');

/** The statuses an action may refuse with. 401 and 407 are the host's: they mean "sign in". */
export type RefusalStatus = 400 | 403 | 404 | 409 | 410 | 412 | 422 | 423 | 429;

/** One reason a request was refused, at its place in the action's input. */
export interface RefusalReason {
  /** A JSON Pointer into the input (`/rows/3/email`); `''` for the input as a whole. */
  pointer: string;
  /** Shown to the caller. */
  detail: string;
  /** A stable, machine-readable reason, `snake_case`. */
  code?: string;
}

export class ActionRefusal extends Error {
  readonly [ACTION_REFUSAL] = true;

  /**
   * @param status one of `RefusalStatus`; the engine answers 500 for any other.
   * @param code a stable, machine-readable reason, `snake_case`.
   * @param message shown to the caller as the problem's `detail` — never put
   *   internal error text in it.
   * @param errors each reason at its place, as the data API answers them; the
   *   first 100 are sent. Needs an engine after 3.0.0-beta.158: an older one
   *   sends the message alone.
   */
  constructor(
    readonly status: RefusalStatus,
    readonly code: string,
    message: string,
    readonly errors?: readonly RefusalReason[],
  ) {
    super(message);
    this.name = 'ActionRefusal';
  }
}
