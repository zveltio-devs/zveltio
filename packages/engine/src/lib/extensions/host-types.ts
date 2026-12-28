/**
 * Types of the engine's own side of an extension. They left the SDK with the
 * inline model: an extension is called with a `host` and sees none of these.
 */

/**
 * One row-level-security condition, as `getRlsFilters` produces it and
 * `applyRlsFilters` consumes it. Opaque in practice — an extension passes the
 * array straight through rather than reading it.
 */
export interface RlsFilter {
  readonly field: string;
  readonly condition: { readonly op: string; readonly value?: unknown };
}

/** What the data API answered a `ctx.internals` write: its HTTP status and JSON body. */
export interface DataApiAnswer {
  status: number;
  body: Record<string, unknown>;
}

/** One `ctx.internals.writeValidationRule` write; `collection` narrows a toggle or delete. */
export type ValidationRuleWrite =
  | {
      op: 'create';
      rule: {
        collection: string;
        field_name: string;
        rule_type: string;
        rule_config?: unknown;
        error_message: string;
        nl_description?: string | null;
      };
      /**
       * Whom the rule binds. Left out: an instance admin writes an instance rule
       * (every tenant), a tenant admin a rule of the request's tenant. `'tenant'`
       * lets an instance admin write one for the request's tenant; a tenant admin
       * asking `'instance'` throws.
       */
      scope?: 'instance' | 'tenant';
    }
  | { op: 'setActive'; id: string; is_active: boolean; collection?: string }
  | { op: 'delete'; id: string; collection?: string };

/** One `ctx.internals.writeValidationRuleGroup` write. */
export type ValidationRuleGroupWrite =
  | {
      op: 'create';
      group: {
        name: string;
        collection: string;
        field_name: string;
        description?: string | null;
        logic?: 'AND' | 'OR';
        rule_ids: string[];
        is_active?: boolean;
      };
    }
  | { op: 'delete'; id: string };

/**
 * The configuration an extension may read — `ctx.config`.
 *
 * Use this instead of `process.env`. An in-process extension reading the
 * environment gets the whole ENGINE environment (database credentials, the auth
 * secret, the field-encryption key), which is both more than any extension
 * needs and a way around the capability gate on `ctx.internals`.
 *
 * Values are live: read them when you need them rather than caching at module
 * scope. It carries no instance credentials: stored files go through
 * `host.files` and `/api/storage` (extension-api v2 entry 5 removed
 * `objectStorage`).
 */
export interface ExtensionConfig {
  /**
   * This extension's own slice of the environment.
   *
   * Everything the deployment set as `ZVELTIO_EXT_<NAME>__<KEY>` appears here as
   * `<KEY>`, and nothing else does. `search` reading `vars.MEILISEARCH_URL` gets
   * `ZVELTIO_EXT_SEARCH__MEILISEARCH_URL`; it cannot see `DATABASE_URL`,
   * `BETTER_AUTH_SECRET`, or another extension's keys. The last `__` ends the
   * name, so each variable names one extension. The single-underscore
   * `ZVELTIO_EXT_<NAME>_<KEY>` is not read (ADR 0063).
   *
   * Use this instead of `process.env`, which from inside an in-process extension
   * is the ENGINE's environment in full.
   *
   * Values are strings — coerce at the point of use, and treat a missing key as
   * "not configured" rather than defaulting to something that half-works.
   */
  readonly vars: Readonly<Record<string, string>>;
  readonly env: 'production' | 'development' | 'test';
  readonly isProduction: boolean;
  /** The engine's public base URL, when the deployment sets one. */
  readonly publicUrl?: string;
  /**
   * Whether the instance has a field-encryption key configured. A boolean by
   * design — to encrypt something use `ctx.internals.encryptSecret`, which is
   * gated by the `secrets` capability. Extensions do not hold key material.
   */
  readonly encryptionConfigured: boolean;
  readonly crossDomainAuth: boolean;
  /** Permits plaintext LDAP binds. Development only. */
  readonly allowInsecureLdap: boolean;
  /**
   * Skips LDAPS certificate verification, for every tenant
   * (`ZVELTIO_ALLOW_UNVERIFIED_LDAPS`, removed in 3.1.0). Absent on an older
   * engine: read it as `?? false`, so verification stays on.
   */
  readonly allowUnverifiedLdaps?: boolean;
  /**
   * Skips the SAML assertion audience check, for every tenant
   * (`ZVELTIO_ALLOW_SAML_ANY_AUDIENCE`, removed in 3.1.0). Absent on an older
   * engine: read it as `?? false`, so the check stays on.
   */
  readonly allowSamlAnyAudience?: boolean;
}

export interface ServiceRegistry {
  /**
   * Publish a service under a name, which must be `<this extension's name>.<x>`.
   * Idempotent: re-registering the same name from the same extension replaces.
   * Throws if a different extension already owns that name.
   */
  register<T = unknown>(name: string, value: T): void;
  /** Remove a service this extension previously registered. No-op if not owned. */
  unregister(name: string): void;
  /**
   * Get a service. Returns `null` if not registered (an optional dependency
   * that is not installed). Throws if its owner is not this extension or one in
   * its manifest `dependencies` / `optionalDependencies`.
   */
  get<T = unknown>(name: string): T | null;
  /** Check if a service is registered. Throws as `get` does for an undeclared owner. */
  has(name: string): boolean;
  /**
   * Wait for a service to be registered. Resolves immediately if already there.
   * Rejects after `timeoutMs` (default 30s) if never registered.
   */
  waitFor<T = unknown>(name: string, timeoutMs?: number): Promise<T>;
  /** List all registered service names — useful for debugging. */
  list(): string[];
}
