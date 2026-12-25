// Tenancy subsystem — the multi-tenant core: per-request tenant context, tenant
// manager, row-level security (RLS) filters, entity-level access, column
// permissions, and the RBAC/permissions engine. Public API; outside (non-test)
// code imports from `lib/tenancy`, never the deep files. Grouped by H-08.
export * from './tenant-context.js';
export { membershipsOf, NO_UNITS } from './tenant-scope.js';
export * from './tenant-manager.js';
export * from './fail-closed-tenant.js';
export * from './rls.js';
export { keepsUnnamed } from './rule-operators.js';
export * from './row-rule-policy.js';
export * from './reconcile-failures.js';
export * from './entity-access.js';
export * from './column-permissions.js';
export * from './permissions.js';
export * from './resource-grants.js';
export * from './denial.js';
export * from './tenant-purge.js';
export {
  lockShareTree,
  pruneShares,
  type RemovedShare,
  shareRefusal,
  shareTriggerRefusal,
  syncSharePolicies,
} from './shares.js';
export * from './temp-privilege.js';
export * from './tenant-index-reconcile.js';
export * from './collection-permissions.js';
export * from './electric-shape.js';
export { inRowUnit, insertUnitOf, inWriteUnit, writeUnitOf } from './unit-window.js';
export { effectiveTimeZone, isTimeZone } from './timezone.js';
