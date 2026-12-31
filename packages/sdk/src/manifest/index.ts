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

const NO_CODE =
  'take it out; an extension brings no code to a front end, only views ("studio.pages")';
/** Manifest keys that were removed, as a path from the root, and what to do about each. */
export const REMOVED_KEYS: Readonly<Record<string, string>> = {
  resources:
    'declare the collections in "collections" and gate each action on one of them, and take it out',
  sensitiveResources:
    'put "defaultGrants": false in the collection\'s file, schema/collections/<name>.json, and take it out',
  forwardCredentials:
    'take it out, and name the headers on the declared route: routes[].forwardCredentials',
  publicRoutes:
    'take it out, and give each route in "routes" that needs no session "access": "public"',
  globalRoutes: 'take it out; an extension answers under /ext/<name>',
  globalRoutesDynamic: 'take it out; an extension answers under /ext/<name>',
  capabilityContract: 'take it out; "zveltioMinVersion" says which engine the extension needs',
  runtime: 'take it out; every extension is JavaScript',
  'contributes.studio': 'take it out; "studio.pages" declares the pages',
  'contributes.client': NO_CODE,
  'contributes.slots': NO_CODE,
  'contributes.clientComponents': NO_CODE,
  'contributes.studioComponents': NO_CODE,
  'contributes.fieldTypes': 'take it out; an extension adds no field types',
  'contributes.stepTypes': 'take it out; an extension adds no flow step types',
  'contributes.collections': 'take it out; "collections" at the top of the manifest declares them',
  'quotas.migrationsMax': 'take it out; an extension has no SQL migrations',
  'engine.isolation': 'take it out; the engine decides where an extension runs',
  'integrity.archiveSha256': 'take it out; the registry computes the hash of the archive',
};

/**
 * Why the manifest may not have `key` in the object at `path` (array positions
 * included): it was removed, or it never was one.
 */
export function keyProblem(path: readonly PropertyKey[], key: string): string {
  const name = [...path.filter((p) => typeof p !== 'number'), key].join('.');
  return Object.hasOwn(REMOVED_KEYS, name)
    ? `"${name}" was removed: ${REMOVED_KEYS[name]}`
    : `unknown key "${[...path, key].join('.')}": take it out, or correct its spelling`;
}
