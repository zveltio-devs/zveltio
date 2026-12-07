/**
 * zveltio tenant list [--url <engine-url>] [--slug <slug>] [--tree] [--json]
 * zveltio tenant create --slug <slug> --name <name> --admin <email> [--parent <id|slug>]
 *                       [--read-scope self|subtree|list|org] [--scope-list <id,…>]
 *                       [--url <engine-url>] [--totp <code>]
 *
 * `/api/tenants` as the signed-in instance administrator (`zveltio login`).
 * The reach is the administrator's assignment in the new tenant, not the
 * tenant's: `--read-scope` re-adds them as owner with it.
 */
import { engineFetch, errorOf } from '../lib/engine-session.js';

interface Tenant {
  id: string;
  slug: string;
  name: string;
  status?: string;
  parent_id: string | null;
}

const urlOf = (url?: string) => url || process.env.ENGINE_URL || 'http://localhost:3000';

/** One line per tenant, two spaces per level; a tenant whose parent is not listed is a root. */
export function renderTree(tenants: Tenant[]): string[] {
  const ids = new Set(tenants.map((t) => t.id));
  const kids = new Map<string | null, Tenant[]>();
  for (const t of [...tenants].sort((a, b) => a.slug.localeCompare(b.slug))) {
    const p = t.parent_id && ids.has(t.parent_id) ? t.parent_id : null;
    kids.set(p, [...(kids.get(p) ?? []), t]);
  }
  const out: string[] = [];
  const walk = (parent: string | null, depth: number) => {
    for (const t of kids.get(parent) ?? []) {
      out.push(`${'  '.repeat(depth)}${t.slug}  ${t.name}  ${t.id}`);
      walk(t.id, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}

/** A configuration change: asks for the step-up only when the session's window is closed. */
async function configCall(url: string, totp: string | undefined, path: string, body: unknown) {
  const init = () => ({
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const res = await engineFetch({ url }, path, init());
  if (res.status !== 403) return res;
  const code = (
    (await res
      .clone()
      .json()
      .catch(() => ({}))) as { code?: string }
  ).code;
  return code === 'step_up_required' ? engineFetch({ url, totp }, path, init(), 'config') : res;
}

async function listTenants(url: string, slug?: string): Promise<Tenant[]> {
  const q = slug === undefined ? '' : `?slug=${encodeURIComponent(slug)}`;
  const res = await engineFetch({ url }, `/api/tenants${q}`);
  if (!res.ok) throw new Error(await errorOf(res));
  return ((await res.json()) as { tenants: Tenant[] }).tenants;
}

function fail(e: unknown): never {
  console.error(
    e instanceof TypeError ? '❌ Cannot reach the engine.' : `❌ ${(e as Error).message}`,
  );
  process.exit(1);
}

export async function tenantListCommand(opts: {
  url?: string;
  slug?: string;
  tree?: boolean;
  json?: boolean;
}) {
  let tenants: Tenant[];
  try {
    tenants = await listTenants(urlOf(opts.url), opts.slug);
  } catch (e) {
    fail(e);
  }
  if (opts.json) {
    console.log(JSON.stringify(tenants, null, 2));
    return;
  }
  const lines = opts.tree
    ? renderTree(tenants)
    : tenants.map((t) => `${t.slug}  ${t.name}  ${t.id}  parent=${t.parent_id ?? '-'}`);
  for (const l of lines) console.log(l);
}

export async function tenantCreateCommand(opts: {
  url?: string;
  slug: string;
  name: string;
  admin: string;
  parent?: string;
  readScope?: string;
  scopeList?: string;
  totp?: string;
}) {
  const url = urlOf(opts.url);
  try {
    let parentId: string | undefined;
    if (opts.parent) {
      const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      parentId = uuid.test(opts.parent)
        ? opts.parent
        : (await listTenants(url, opts.parent))[0]?.id;
      if (!parentId) throw new Error(`No tenant ${opts.parent} to be the parent.`);
    }
    const res = await configCall(url, opts.totp, '/api/tenants', {
      slug: opts.slug,
      name: opts.name,
      admin_user_email: opts.admin,
      ...(parentId ? { parent_id: parentId } : {}),
    });
    if (res.status !== 201) throw new Error(await errorOf(res));
    const { tenant } = (await res.json()) as { tenant: Tenant };
    console.log(`✅ ${tenant.slug} created (${tenant.id})${parentId ? ` under ${parentId}` : ''}.`);
    if (opts.readScope) {
      const reach = await configCall(url, undefined, `/api/tenants/${tenant.id}/members`, {
        user_email: opts.admin,
        role: 'owner',
        read_scope: opts.readScope,
        ...(opts.scopeList ? { scope_list: opts.scopeList.split(',').map((s) => s.trim()) } : {}),
      });
      if (reach.status !== 201) {
        throw new Error(`tenant created, reach refused: ${await errorOf(reach)}`);
      }
      console.log(`   ${opts.admin} reads ${opts.readScope}.`);
    }
  } catch (e) {
    fail(e);
  }
}
