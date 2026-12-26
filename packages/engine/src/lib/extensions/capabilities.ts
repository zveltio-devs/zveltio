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
 *  3. **It is designed, not subtracted.** Closing the load-time isolation gap
 *     meant dropping field types, cron and cleanup from worker-isolated
 *     extensions — "the wide API minus what did not fit". That produces a
 *     surface nobody can build against coherently. This list is the surface a
 *     third party is meant to program against, chosen up front.
 *
 * Adding a capability is a contract change: it must be versioned, because once
 * third parties build against it you cannot subtract. See CAPABILITY_CONTRACT_VERSION.
 */

/**
 * Bumped whenever a capability is added, removed or its meaning changes.
 * The manifest may pin `capabilityContract` to refuse loading against an engine
 * that speaks a different major version.
 */
// 2: `auth:users`, 3: `data:write`, 4: `tenant:enter` (implied by `db:admin`),
// 5: `identity:provision`, 6: `audit:read`, 7: `auth:users` also reads (exportUserData),
// 8: `data:system`, 9: `files` no longer covers `moveToTrash`, retired (ADR 0034 Q2),
// 10: `auth:session` is `host.identity`, no longer `createBetterAuthSession` (ADR 0039),
// 11: `identity:provision` is `host.identity`'s directory, `auth:users` no longer
// covers `revokeUserSessions`, `setUserActive`, `liftOwnBan` (ADR 0039 decision 9),
// 12: `auth:users` no longer covers `deleteUser`; erasing one's own account is
// `DELETE /api/me` (ADR 0046), 13: `storage` removed, `ctx.config.objectStorage`
// gone (extension-api v2 entry 5), 14: `secrets` no longer covers `deriveTokenHash`,
// removed (v2 entry 10), 15: `files:expire`,
// 16: `mail:send`, and `documents` is a job's too (ADR 0092)
export const CAPABILITY_CONTRACT_VERSION = 16;

/**
 * Every capability an extension may declare.
 *
 * `net:<host>` is the one parameterised form — an extension declares each
 * outbound host it needs (`net:api.stripe.com`), so review sees the egress list
 * rather than a blanket "this extension uses the network".
 */
export const CAPABILITIES = [
  /**
   * Cross-tenant database handle (`ctx.adminDb`). The most dangerous one.
   * Implies `tenant:enter`.
   */
  'db:admin',
  /**
   * Let `ctx.internals.withTenantIsolation` enter a tenant other than the one
   * the request or job runs as — or any tenant where none runs (load time, a
   * timer). Without it (or `db:admin`) that helper enters only the running
   * tenant. Grants nothing else: no `adminDb`, no table beyond `ctx.db`'s.
   * `storage/cloud` needs it: a share link names no firm, the token row does.
   */
  'tenant:enter',
  /** Enqueue schema changes (DDL) — creates/alters physical tables. */
  'ddl',
  /** Encrypt/decrypt values with the engine's field key. */
  'secrets',
  /**
   * Sign a person in from a declared public route (`host.identity`, ADR 0039):
   * the extension asserts who signed in at its provider, the engine finds the
   * account, opens the session and audits it.
   */
  'auth:session',
  /**
   * Read what the engine holds about a user in every tenant (`exportUserData`):
   * a data-subject access request (GDPR). Erasure is the subject's own
   * `DELETE /api/me` (ADR 0046); directory offboarding is `identity:provision`'s,
   * scoped to the accounts a provider provisioned (ADR 0039 decision 9).
   */
  'auth:users',
  /**
   * Directory provisioning from a declared public route (`host.identity`'s
   * `provision`, `update`, `setActive`, `remove`, `list`, `get`; ADR 0039
   * decision 9): new accounts the extension links to its own ids, in the
   * running tenant, as `member`. It reaches only the accounts it provisioned
   * there; never an existing account, a god or an admin.
   */
  'identity:provision',
  /**
   * Declarable, unlocks nothing since 3.0.0-beta.136: the audit reads it gated
   * left `ctx.internals` with analytics/dashboard (ADR 0065). Kept so manifests
   * that declare it still validate.
   */
  'audit:read',
  /**
   * Write collection records through the data API's own path, as the request's
   * caller (`createRecord` / `updateRecord` / `deleteRecord`). Declared because
   * a write is authority even when it is the caller's own: review sees which
   * extensions write user data on a user's behalf.
   */
  'data:write',
  /**
   * Act as the system inside the running tenant, for named collections
   * (`ctx.internals.asSystem`): collection permissions stand down for that
   * call, tenant isolation and the table guard do not. For work that is more
   * than the caller may do — stock a customer cannot edit, a counter a form
   * bumps. Every call is audited.
   */
  'data:system',
  /** Send notifications to users. */
  'notifications',
  /**
   * Stored files: a job's `host.files` — get the files its user handed it, put
   * the one they asked for (ADR 0032); a route's `host.files`, put and delete
   * as its caller (ADR 0034).
   */
  'files',
  /**
   * Delete a tenant's stored files by folder and age, whoever uploaded them
   * (a job's `host.files.expire`, ADR 0091): what a retention rule does.
   */
  'files:expire',
  /**
   * Send mail to any address through the engine's own mail server, from its
   * configured sender (a job's `host.mail.send`, ADR 0092).
   */
  'mail:send',
  /** Render PDFs and HTML templates. */
  'documents',
  /** Run an edge function. */
  'edge-functions',
  /** Inspect the database schema / extension registry. */
  'introspection',
  /** Register cron schedules. */
  'cron',
  /** Contribute engine-side field types (code-backed). First-party only. */
  'field-types',
] as const;

export type Capability = (typeof CAPABILITIES)[number];

const CAPABILITY_SET: ReadonlySet<string> = new Set(CAPABILITIES);

/**
 * Coarse labels the catalogue already declares, kept accepted so existing
 * manifests keep validating. They grant and deny nothing.
 *
 * They predate any enforcement: `database` appears in 55 manifests and cannot
 * mean anything, because `ctx.db` is table-restricted for every extension
 * whether or not it is declared. `network` is the one worth replacing — with
 * `net:<host>`, which review can actually read as an egress list.
 *
 * `storage` is neither: it handed the instance's S3 keys and was removed
 * (extension-api v2 entry 5); a manifest declaring it is refused.
 *
 * @deprecated Declare a capability from CAPABILITIES instead.
 */
const LEGACY_LABELS: ReadonlySet<string> = new Set(['database', 'settings', 'network']);

/** Whether `value` is a legacy no-op label rather than an enforced capability. */
export function isLegacyLabel(value: string): boolean {
  return LEGACY_LABELS.has(value);
}

/** `net:<host>` — an outbound destination, declared per host. */
const NET_RE = /^net:[a-z0-9.*-]+(?::\d+)?$/i;

/** Whether `value` is a capability this engine understands. */
export function isKnownCapability(value: string): boolean {
  return CAPABILITY_SET.has(value) || NET_RE.test(value) || LEGACY_LABELS.has(value);
}

/** The outbound hosts a capability list permits. */
export function declaredNetHosts(capabilities: readonly string[]): string[] {
  return capabilities.filter((c) => NET_RE.test(c)).map((c) => c.slice(4));
}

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
  // Schema
  enqueueDDLJob: 'ddl',
  extensionRegistry: 'introspection',
  // Secrets — 26 call sites across the catalogue, previously ungated
  encryptSecret: 'secrets',
  decryptSecret: 'secrets',
  // Identity — "read what the engine holds about anyone"
  exportUserData: 'auth:users',
  // Collection records, as the request's caller
  createRecord: 'data:write',
  updateRecord: 'data:write',
  deleteRecord: 'data:write',
  // Beyond the caller, inside the tenant
  asSystem: 'data:system',
  enqueue: 'data:system',
  // Messaging
  sendNotification: 'notifications',
  // Rendering
  generatePDFAsync: 'documents',
  // Compute
  runEdgeFunction: 'edge-functions',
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
