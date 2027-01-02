/**
 * Nav model — the source of truth for the admin sidebar's grouped items.
 * Labels are Paraglide keys resolved at render time in Sidebar / MobileSidebar.
 */
import { resolve } from '$app/paths';
import {
  LayoutDashboard,
  PanelsTopLeft,
  Database,
  UserCheck,
  Users,
  Shield,
  Webhook,
  Settings,
  HardDrive,
  Key,
  LogIn,
  ClipboardList,
  Languages,
  Upload,
  Bell,
  Download,
  Workflow,
  Package,
  Plug,
  Building2,
  Images,
  DatabaseBackup,
  Layout,
  CheckSquare,
  Code,
  Bookmark,
  Activity,
  LayoutGrid,
  Zap,
  Sparkles,
  ShieldCheck,
  Stethoscope,
} from '@lucide/svelte';
import type { Component } from 'svelte';
import { navIcon } from '@zveltio/ui/view/icons';
import {
  EXT_NAV_GROUP_ORDER,
  type ExtensionMeta,
  type ExtensionNavGroupId,
  type ExtensionPage,
  menuPage,
  resolveExtensionNavGroup,
} from '@zveltio/ui/view/pages';
import { labelText } from '#lib/i18n.svelte.js';

export type { ExtensionMeta, ExtensionNavGroupId };

/** Paraglide message key under `nav.*` or `nav.group.*`. */
export type NavLabelKey = string;

/** Core Studio route — label via Paraglide `labelKey`. */
export type CoreNavItem = {
  href: string;
  icon: Component;
  labelKey: NavLabelKey;
  ext?: string /** The engine keeps it for the installation's administrator. */;
  instance?: true;
};
/** Extension route — the manifest's label, translated when it is a message key. */
export type ExtensionNavItem = { href: string; icon: Component; label: string };
export type NavGroup = { labelKey?: NavLabelKey; items: CoreNavItem[] };

export type ExtensionNavGroup = { id: ExtensionNavGroupId; items: ExtensionNavItem[] };

interface ExtensionState {
  initialized: boolean;
  meta: ExtensionMeta[];
  isActive(name: string): boolean;
  mayRead(collection: string): boolean;
  mayRun(action: string): boolean;
}

const RAW_NAV: NavGroup[] = [
  {
    items: [
      {
        href: resolve(''),
        icon: LayoutDashboard,
        labelKey: 'nav.dashboard',
      },
      {
        href: resolve(`onboarding`),
        icon: Zap,
        labelKey: 'nav.quickSetup',
        instance: true,
      },
    ],
  },

  {
    labelKey: 'nav.group.build',
    items: [
      {
        href: resolve(`collections`),
        icon: Database,
        labelKey: 'nav.collections',
      },
      {
        // The application templates are the `templates/*` extensions (ADR 0049).
        href: resolve(`marketplace?category=templates`),
        icon: Sparkles,
        labelKey: 'nav.templates',
        instance: true,
      },

      {
        href: resolve(`media`),
        icon: Images,
        labelKey: 'nav.media',
        ext: 'content/media',
      },
    ],
  },

  {
    labelKey: 'nav.group.security',
    items: [
      { href: resolve(`members`), icon: UserCheck, labelKey: 'nav.members' },
      { href: resolve(`users`), icon: Users, labelKey: 'nav.users', instance: true },
      {
        href: resolve(`permissions`),
        icon: Shield,
        labelKey: 'nav.permissions',
        instance: true,
      },
      {
        href: resolve(`rls`),
        icon: Shield,
        labelKey: 'nav.rowSecurity',
        instance: true,
      },

      {
        href: resolve(`column-permissions`),
        icon: Shield,
        labelKey: 'nav.columnSecurity',
        instance: true,
      },

      {
        href: resolve(`api-keys`),
        icon: Key,
        labelKey: 'nav.apiKeys',
      },

      {
        href: resolve(`sso`),
        icon: LogIn,
        labelKey: 'nav.sso',
        instance: true,
      },

      {
        href: resolve(`tenants`),
        icon: Building2,
        labelKey: 'nav.tenants',
        instance: true,
      },
    ],
  },

  {
    labelKey: 'nav.group.workflows',
    items: [
      {
        href: resolve(`flows`),
        icon: Workflow,
        labelKey: 'nav.flows',
      },

      {
        href: resolve(`webhooks`),
        icon: Webhook,
        labelKey: 'nav.webhooks',
      },

      {
        href: resolve(`notifications`),
        icon: Bell,
        labelKey: 'nav.notifications',
      },

      {
        href: resolve(`workflow/approvals`),
        icon: CheckSquare,
        labelKey: 'nav.approvals',
        ext: 'workflow/approvals',
      },
    ],
  },
  {
    labelKey: 'nav.group.insights',
    items: [
      {
        href: resolve(`advisor`),
        icon: Stethoscope,
        labelKey: 'nav.advisor',
        instance: true,
      },

      {
        href: resolve(`audit`),
        icon: ClipboardList,
        labelKey: 'nav.auditLog',
        instance: true,
      },

      {
        href: resolve(`request-logs`),
        icon: Activity,
        labelKey: 'nav.requestLogs',
        instance: true,
      },
    ],
  },

  {
    labelKey: 'nav.group.developer',
    items: [
      {
        href: resolve(`developer/edge-functions`),
        icon: Code,
        labelKey: 'nav.edgeFunctions',
      },
      {
        href: resolve(`developer/validation`),
        icon: ShieldCheck,
        labelKey: 'nav.validationRules',
      },
      {
        href: resolve(`developer/views`),
        icon: PanelsTopLeft,
        labelKey: 'nav.viewPreview',
      },

      {
        href: resolve(`rpc`),
        icon: Zap,
        labelKey: 'nav.rpcFunctions',
        instance: true,
      },

      {
        href: resolve(`virtual-collections`),
        icon: Plug,
        labelKey: 'nav.virtualCollections',
      },

      {
        href: resolve(`saved-queries`),
        icon: Bookmark,
        labelKey: 'nav.savedQueries',
      },
    ],
  },

  {
    labelKey: 'nav.group.system',
    items: [
      {
        href: resolve(`storage`),
        icon: HardDrive,
        labelKey: 'nav.storage',
      },

      {
        href: resolve(`backup`),
        icon: DatabaseBackup,
        labelKey: 'nav.backup',
        instance: true,
      },

      // The extensions declare `/admin/data/import` and `/admin/data/export` and
      // ship a schema for each — richer than the pages that used to sit at the
      // short paths, which had no upsert key, no "create missing columns" and
      // no export history. Pointing at the canonical path means one
      // implementation instead of two.
      {
        href: resolve(`data/import`),
        icon: Upload,
        labelKey: 'nav.import',
        ext: 'data/import',
      },

      {
        href: resolve(`data/export`),
        icon: Download,
        labelKey: 'nav.export',
        ext: 'data/export',
      },

      {
        href: resolve(`i18n`),
        icon: Languages,
        labelKey: 'nav.translations',
        ext: 'i18n/translations',
      },

      {
        href: resolve(`marketplace`),
        icon: Package,
        labelKey: 'nav.marketplace',
        instance: true,
      },

      {
        href: resolve(`settings`),
        icon: Settings,
        labelKey: 'nav.settings',
      },
    ],
  },
];

const RAW_NAV_EXT_NAMES: Set<string> = new Set(
  RAW_NAV.flatMap((g) => g.items)
    .filter((i) => i.ext)
    .map((i) => i.ext!),
);

function metaToNavItem(meta: ExtensionMeta, page: ExtensionPage): ExtensionNavItem {
  const slug = page.path.replace(/^\/admin\//, '').replace(/^\//, '');
  return {
    href: resolve(slug),
    icon: navIcon(page.icon),
    label: labelText(page.label) || meta.displayName || meta.name,
  };
}

/** Whether a menu entry of the extension leads anywhere: a page this person can use, or none declared. */
function leadsSomewhere(extensions: ExtensionState, name: string): boolean {
  const meta = extensions.meta.find((x) => x.name === name);
  return !meta?.studio?.pages?.length || !!menuPage(meta, extensions.mayRead, extensions.mayRun);
}

/**
 * `administers` false leaves only the entries that belong to an extension;
 * `instance` false drops those only the installation's administrator may use.
 */
export function buildNavModel(
  extensions: ExtensionState,
  administers = true,
  instance = true,
): NavGroup[] {
  return RAW_NAV.map((g) => ({
    ...g,
    items: g.items.filter(
      (it) =>
        (it.ext && extensions.isActive(it.ext) && leadsSomewhere(extensions, it.ext)) ||
        (!it.ext && administers && (instance || !it.instance)),
    ),
  })).filter((g) => g.items.length > 0);
}

export function buildExtensionNavGroups(extensions: ExtensionState): ExtensionNavGroup[] {
  if (!extensions.initialized) return [];

  const buckets = new Map<ExtensionNavGroupId, ExtensionNavItem[]>();
  for (const id of EXT_NAV_GROUP_ORDER) buckets.set(id, []);

  for (const m of extensions.meta) {
    if (!extensions.isActive(m.name)) continue;
    if (RAW_NAV_EXT_NAMES.has(m.name)) continue;
    // Only extensions that declare actual pages get a nav entry. A studio
    // contributor with no pages (e.g. content/pdf-viewer = a field-type/asset
    // preview) must NOT produce a phantom nav item that 404s.
    // Nor may one whose screens this person cannot read (`menuPage`).
    const page = menuPage(m, extensions.mayRead, extensions.mayRun);
    if (!page) continue;
    const groupId = resolveExtensionNavGroup(m);
    buckets.get(groupId)!.push(metaToNavItem(m, page));
  }

  return EXT_NAV_GROUP_ORDER.map((id) => ({ id, items: buckets.get(id)! })).filter(
    (g) => g.items.length > 0,
  );
}

/** Flat extension nav. */
export function buildExtensionNav(extensions: ExtensionState): ExtensionNavItem[] {
  return buildExtensionNavGroups(extensions).flatMap((g) => g.items);
}

/** Cmd+K palette row — labels resolved by caller (Paraglide / manifest). */
export type PaletteNavItem = {
  label: string;
  href: string;
  icon: Component;
  group: string;
  sub?: string;
};

export function buildPaletteNavItems(
  extensions: ExtensionState,
  resolveCoreLabel: (key: NavLabelKey) => string,
  resolveExtGroupLabel: (id: ExtensionNavGroupId) => string,
  navigationGroupLabel: string,
  administers = true,
  instance = true,
): PaletteNavItem[] {
  const out: PaletteNavItem[] = [];
  for (const g of buildNavModel(extensions, administers, instance)) {
    const group = g.labelKey ? resolveCoreLabel(g.labelKey) : navigationGroupLabel;
    for (const it of g.items) {
      out.push({
        label: resolveCoreLabel(it.labelKey),
        href: it.href,
        icon: it.icon,
        group,
      });
    }
  }
  for (const g of buildExtensionNavGroups(extensions)) {
    const group = resolveExtGroupLabel(g.id);
    for (const it of g.items) {
      out.push({ label: it.label, href: it.href, icon: it.icon, group });
    }
  }
  return out;
}

/** The core screen at `path` when only the installation's administrator may use it. */
export function instanceScreen(path: string): CoreNavItem | undefined {
  const at = (href: string) => href.replace(/\/$/, '');
  return RAW_NAV.flatMap((g) => g.items).find(
    (i) => i.instance && (at(path) === at(i.href) || at(path).startsWith(`${at(i.href)}/`)),
  );
}
