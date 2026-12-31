/**
 * The extension capability contract.
 *
 * Every powerful thing an extension can reach through `ctx.internals` is named
 * here and must be declared in the manifest's `permissions` array. Anything not
 * declared throws on use, with a message naming the capability to add.
 *
 * Three properties matter, and each is a lesson from the audit:
 *
 *  1. **Enforcement lives on the HOST side of the boundary.** This module is
 *     consulted in `buildRestrictedContext`, in the engine, when handing the
 *     context to an extension — not inside the extension's own execution. The
 *     previous capability policy (`hasCapability`) failed because its only
 *     production call site was the WASM host, so for JS extensions no denial
 *     was reachable: the policy was documented but dead.
 *
 *  2. **The list is measured, not invented.** Each entry below exists because
 *     something in the catalogue reaches for it. A contract with capabilities
 *     nobody uses is a contract that has to be carried across every future
 *     boundary for nothing — `queryAlter` and `entityAccess` are in the
 *     extension API today with zero users, and they are exactly the kind of
 *     surface that made isolation expensive.
 *
 *  3. **A name that opens nothing is removed and refused** (ADR 0108), never
 *     kept declarable. The names, and what is said of the removed ones, are in
 *     `@zveltio/sdk/validate`, so `extension validate` answers as the engine does.
 *
 * What each name opens:
 *
 * - `auth:session`: sign a person in from a declared public route
 *   (`host.identity`, ADR 0039): the extension asserts who signed in at its
 *   provider, the engine finds the account, opens the session and audits it.
 * - `identity:provision`: directory provisioning from a declared public route
 *   (`host.identity`'s `provision`, `update`, `setActive`, `remove`, `list`,
 *   `get`; ADR 0039 decision 9): new accounts the extension links to its own
 *   ids, in the running tenant, as `member`. It reaches only the accounts it
 *   provisioned there; never an existing account, a god or an admin.
 * - `data:write`: write collection records through the data API's own path, as
 *   the request's caller. Declared because a write is authority even when it is
 *   the caller's own: review sees which extensions write on a user's behalf.
 * - `data:system`: act as the system inside the running tenant: a job,
 *   `host.own`, and `host.enqueue` in a public route.
 * - `files`: stored files: a job's `host.files` — get the files its user handed
 *   it, put the one they asked for (ADR 0032); a route's `host.files`, put and
 *   delete as its caller (ADR 0034).
 * - `files:expire`: delete a tenant's stored files by folder and age, whoever
 *   uploaded them (a job's `host.files.expire`, ADR 0091).
 * - `mail:send`: send mail to any address through the engine's own mail server,
 *   from its configured sender (a job's `host.mail.send`, ADR 0092).
 * - `documents`: render PDFs (`host.pdf`).
 */

import type { PERMISSIONS } from '@zveltio/sdk/validate';

/** Every capability an extension may declare in `permissions`. */
export type Capability = (typeof PERMISSIONS)[number];

export class CapabilityDeniedError extends Error {
  constructor(
    readonly extName: string,
    readonly capability: Capability,
    readonly member: string,
    /**
     * True when the manifest DOES declare the capability but no administrator
     * approved it. The two cases need different messages: one is fixed by the
     * extension author editing a manifest, the other by an administrator
     * clicking approve. Telling an operator to "add it to manifest.json" when
     * it is already there sends them to the wrong place entirely.
     */
    readonly awaitingApproval = false,
  ) {
    super(
      awaitingApproval
        ? `Extension "${extName}" used ctx.internals.${member}, which needs the ` +
            `"${capability}" capability. Its manifest declares it, but no administrator ` +
            `has approved it — the extension is running without it. Approve with ` +
            `POST /api/marketplace/${extName}/approve-capabilities, then reload the extension.`
        : `Extension "${extName}" used ctx.internals.${member} without declaring the ` +
            `"${capability}" capability. Add it to "permissions" in manifest.json. ` +
            `Capabilities are shown to the administrator at install time, so an ` +
            `extension that needs more power has to ask for it visibly.`,
    );
    this.name = 'CapabilityDeniedError';
  }
}

/**
 * Which capability each guarded `ctx.internals` member requires.
 *
 * Members absent from this map are ungated — they are helpers with no ambient
 * authority (`validatePublicUrl`, `buildCondition`, …). Gating those would add
 * friction without removing power.
 */
export const INTERNALS_CAPABILITY: Readonly<Record<string, Capability>> = {
  // Collection records, as the request's caller
  createRecord: 'data:write',
  updateRecord: 'data:write',
  deleteRecord: 'data:write',
  // A job from a public route, which has no caller
  enqueue: 'data:system',
};

/**
 * Members that act AS the calling extension, keyed by the bag that has them.
 * The bag's own copies have no caller; `gateInternals` asks `bind` for copies
 * that carry `ext:<name>`, so the identity comes from the host's record of who
 * is calling and never from an argument an extension could forge.
 */
type BindCaller = (caller: string, granted: ReadonlySet<string>) => Record<string, unknown>;
const callerBound = new WeakMap<object, BindCaller>();

/**
 * Register how `bag`'s caller-bound members are built for one extension.
 * `granted` is what the gate enforces, for a member whose power depends on its
 * arguments rather than on being called at all (`withTenantIsolation`).
 */
export function bindsCaller<T extends object>(
  bag: T,
  bind: (caller: string, granted: ReadonlySet<string>) => Partial<T>,
): T {
  callerBound.set(bag, bind as BindCaller);
  return bag;
}

/** What each extension's latest `gateInternals` granted: for host code acting for it. */
const grantedTo = new Map<string, ReadonlySet<string>>();

/** Does `extName` hold `capability`, as its gate enforces it? */
export const holdsCapability = (extName: string, capability: string): boolean =>
  grantedTo.get(extName)?.has(capability) === true;

/** What each extension's latest `gateInternals` was told is declared but not approved. */
const pendingFor = new Map<string, ReadonlySet<string>>();

/** An unloaded extension holds nothing: host code acting for it is refused. */
export function forgetCapabilities(extName: string): void {
  grantedTo.delete(extName);
  pendingFor.delete(extName);
}

/**
 * The denial for host code acting for `extName`, phrased as the gate phrases
 * it: "approve it" when the manifest declares the capability, "declare it"
 * when it does not.
 */
export const capabilityDenied = (
  extName: string,
  capability: Capability,
  member: string,
): CapabilityDeniedError =>
  new CapabilityDeniedError(
    extName,
    capability,
    member,
    pendingFor.get(extName)?.has(capability) === true,
  );

/**
 * Wrap an internals bag so each guarded member throws unless the extension
 * declared its capability.
 *
 * The wrapper is a Proxy rather than a rebuilt object so a member added to
 * ExtensionInternals later is ungated-but-present by default, instead of
 * silently disappearing — a missing helper is a confusing bug, whereas an
 * ungated one is a review item caught by the test that asserts every guarded
 * member is mapped.
 */
export function gateInternals<T extends object>(
  extName: string,
  internals: T,
  capabilities: readonly string[],
  /**
   * Capabilities the manifest declares but no administrator approved. Used only
   * to phrase the denial correctly — they are NOT granted.
   */
  pending: readonly string[] = [],
): T {
  // `ctx.internals` is optional on the context type and absent in some callers
  // (test stubs, and any path that builds a context before internals exist).
  // A guard that crashes the loader when there is nothing to guard would be a
  // worse failure than the one it prevents.
  if (internals === null || typeof internals !== 'object') return internals;

  const granted = new Set(capabilities);
  grantedTo.set(extName, granted);
  const awaiting = new Set(pending);
  pendingFor.set(extName, awaiting);
  const bound: Record<string, unknown> =
    callerBound.get(internals)?.(`ext:${extName}`, granted) ?? {};

  const handler: ProxyHandler<T> = {
    get(target, prop, receiver) {
      if (typeof prop !== 'string') return Reflect.get(target, prop, receiver);
      const value = Object.hasOwn(bound, prop) ? bound[prop] : Reflect.get(target, prop, receiver);

      const required = INTERNALS_CAPABILITY[prop];
      if (!required || granted.has(required)) return value;
      const unapproved = awaiting.has(required);

      // Throw at CALL time, not at property access: extensions destructure
      // (`const { decryptSecret } = ctx.internals`) at module scope, and
      // throwing there would fail the load with a stack that points nowhere
      // near the offending call.
      if (typeof value === 'function') {
        return () => {
          throw new CapabilityDeniedError(extName, required, prop, unapproved);
        };
      }
      throw new CapabilityDeniedError(extName, required, prop, unapproved);
    },
    // Without this trap `Object.getOwnPropertyDescriptor(ctx.internals, m).value`
    // read the raw bag: every gated member ungated, every bound one caller-less.
    getOwnPropertyDescriptor(target, prop) {
      const desc = Reflect.getOwnPropertyDescriptor(target, prop);
      if (!desc || typeof prop !== 'string' || !('value' in desc)) return desc;
      try {
        return { ...desc, value: handler.get?.(target, prop, target) };
      } catch {
        // A denied non-function member: describe it as absent of a value.
        return { ...desc, value: undefined };
      }
    },
  };
  return new Proxy(internals, handler);
}
