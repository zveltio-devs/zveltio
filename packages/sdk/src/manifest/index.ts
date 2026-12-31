/**
 * What a manifest may ask for, and what it may no longer say (ADR 0108). One
 * list for both readers: `validateManifest` (`extension validate`, `pack`) and
 * the engine's `ManifestSchema`, which refuses the load.
 */

/** Every name `permissions` takes. The engine's `capabilities.ts` says what each one opens. */
export const PERMISSIONS = [
  'auth:session',
  'identity:provision',
  'data:write',
  'data:system',
  'files',
  'files:expire',
  'mail:send',
  'documents',
] as const;

const REMOVED = 'it opened nothing. Take it out of "permissions"';
const REMOVED_PERMISSIONS: Readonly<Record<string, string>> = {
  'db:admin': REMOVED,
  'tenant:enter': REMOVED,
  ddl: `${REMOVED}; the engine creates the collections that "collections" declares`,
  secrets: `${REMOVED}; mark a field "encrypted": true in its collection file`,
  'auth:users': REMOVED,
  'audit:read': REMOVED,
  notifications: REMOVED,
  'edge-functions': REMOVED,
  introspection: REMOVED,
  cron: `${REMOVED}; a job runs on its "schedule"`,
  'field-types': REMOVED,
  database: REMOVED,
  settings: REMOVED,
  network: `${REMOVED}; a job names its hosts in "egress"`,
  storage: `${REMOVED}; "files" is the one for stored files`,
};

/** Why `permissions` may not hold `name`, or null when it may. */
export function permissionProblem(name: string): string | null {
  if ((PERMISSIONS as readonly string[]).includes(name)) return null;
  const removed = name.startsWith('net:')
    ? REMOVED_PERMISSIONS.network
    : Object.hasOwn(REMOVED_PERMISSIONS, name)
      ? REMOVED_PERMISSIONS[name]
      : undefined;
  return removed
    ? `permission "${name}" was removed: ${removed}`
    : `Unknown permission "${name}". Known: ${PERMISSIONS.join(', ')}`;
}

/** Manifest keys that were removed, as a path from the root, and what to do about each. */
export const REMOVED_KEYS = {
  publicRoutes:
    '"publicRoutes" was removed: take it out, and give each route in "routes" that needs no session "access": "public"',
  globalRoutes: '"globalRoutes" was removed: take it out; an extension answers under /ext/<name>',
  globalRoutesDynamic:
    '"globalRoutesDynamic" was removed: take it out; an extension answers under /ext/<name>',
  capabilityContract:
    '"capabilityContract" was removed: take it out; "zveltioMinVersion" says which engine the extension needs',
  'contributes.stepTypes':
    '"contributes.stepTypes" was removed: take it out; an extension adds no flow step types',
  'contributes.collections':
    '"contributes.collections" was removed: take it out; "collections" at the top of the manifest declares them',
} as const;
