// Extensions subsystem — the extension loader, registry, marketplace/download,
// sandbox, licensing, dependency + path resolution, and the H-04 load pipeline
// (discovery, lifecycle, register, manifest-schema, migration-runner, …). Public
// API; outside (non-test) code imports from `lib/extensions`, never deep files.
export * from './activation.js';
export * from './extension-catalog.js';
// The clock of a job's declared `schedule` (ADR 0048 d1); started at boot.
export { startScheduleTicks, unregisterJobs } from './jobs.js';
export { ManifestSchema } from './manifest-schema.js';
export { finalizeExtensionLoad } from './register.js';
export { jobsWait } from './job-runner.js';
export * from './extension-context.js';
export * from './extension-deps.js';
export * from './extension-download.js';
export * from './extension-errors.js';
export * from './extension-loader.js';
export * from './ext-sql-policy.js';
export { refreshForwardApproval } from './consent.js';
export {
  actionHostCall,
  crossedRefusal,
  forgetActions,
  listRunnableActions,
  refusalProblem,
} from './actions.js';
export { idpIdentifierHash, listSignInProviders } from './sign-in.js';
// The request tenant's overview (ADR 0065, `GET /api/tenants/current/overview`).
export {
  countAuditActivity,
  countMembers,
  getDataStats,
  listRoles,
  readAuditActivity,
} from './tenant-facts.js';
export * from './extension-marketplace-routes.js';
export * from './extension-paths.js';
export * from './extension-registry.js';
export * from './extension-utils.js';

// `_internalForTests` is a test-only hook exported by both extension-context and
// extension-loader; tests import it via deep paths, so the barrel value is
// unused. Re-export one explicitly to resolve the `export *` ambiguity.
export { _internalForTests } from './extension-context.js';
