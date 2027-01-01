<script lang="ts">
import { i18n, m } from '#lib/i18n.svelte.js';
import { onMount } from 'svelte';
import { api, settingsApi } from '#lib/api.js';
import {
  Globe,
  Palette,
  Mail,
  Shield,
  Save,
  LoaderCircle,
  Eye,
  EyeOff,
  Gauge,
  SlidersHorizontal,
} from '@lucide/svelte';
import ConfirmModal from '#lib/components/common/ConfirmModal.svelte';
import PageHeader from '#lib/components/common/PageHeader.svelte';
import { refreshFormat } from '#lib/stores/format.svelte.js';
import { toast } from '#lib/stores/toast.svelte.js';
import Slot from '#lib/components/common/Slot.svelte';
import AccountMailsPanel from '#lib/components/admin/AccountMailsPanel.svelte';
import LimitsPanel from '#lib/components/admin/LimitsPanel.svelte';
import ThemeEditor from '#lib/components/admin/ThemeEditor.svelte';
import { auth } from '#lib/auth.svelte.js';

let loading = $state(true);
let saving = $state(false);
let saved = $state(false);
let loadError = $state('');
// The settings are the installation's: a unit's administrator has the unit's own
// time zone, theme and limits here, and nothing else.
let unitOnly = $state(false);
let rlError = $state('');
let tab = $state<'general' | 'branding' | 'smtp' | 'security' | 'rate_limiting' | 'limits'>(
  'general',
);
let showSmtpPass = $state(false);

let s = $state({
  app_name: 'Zveltio',
  site_url: '',
  logo_url: '',
  smtp_host: '',
  smtp_port: 587,
  smtp_user: '',
  smtp_pass: '',
  smtp_from: '',
  smtp_secure: false,
  two_factor_enabled: false,
  breached_password_check: false,
  email_code_sign_in: false,
  registration_enabled: false,
  maintenance_mode: false,
  // better-auth's own 7 days, in force until one is saved.
  session_expiry_hours: 168,
  // Regional — read by $lib/stores/format.svelte.ts for all date display.
  language: '',
  timezone: '',
  date_format: '',
});

// What the engine holds. Save sends only what differs: a default shown for a
// setting nobody chose must not become one somebody did.
let stored = $state.raw<Partial<typeof s>>({});

// Whose mail server is in force: the environment's wins over the fields here.
let mailSource = $state<'environment' | 'settings' | null>(null);

// A message through the server in force, so what is typed must be saved first.
const mailUnsaved = $derived(
  (Object.keys(s) as (keyof typeof s)[]).some((k) => k.startsWith('smtp_') && s[k] !== stored[k]),
);
let mailTesting = $state(false);
let mailTest = $state<{ ok: boolean; message: string } | null>(null);

async function testMail() {
  mailTesting = true;
  mailTest = null;
  try {
    const { sent_to } = await api.post<{ sent_to: string }>('/api/settings/email/test', {});
    mailTest = { ok: true, message: m['settings.mailTestSent']({ email: sent_to }) };
  } catch (err) {
    const { code, message } = err as { code?: string; message?: string };
    mailTest = {
      ok: false,
      message:
        code === 'email_not_configured'
          ? m['settings.mailTestNone']()
          : m['settings.mailTestFailed']({ error: message ?? String(err) }),
    };
  } finally {
    mailTesting = false;
  }
}

// Rate limiting — per-tier configs from zv_rate_limit_configs
let rlTiers = $state<
  Array<{
    key_prefix: string;
    window_ms: number;
    max_requests: number;
    is_active: boolean;
    description: string;
  }>
>([]);
// The Security tab's limit is the `api` tier of the Rate limiting tab.
const apiTier = $derived(rlTiers.find((t) => t.key_prefix === 'api' && t.is_active));
let apiLimitEdited = $state(false);
let rlSaving = $state<string | null>(null);
let rlResetting = $state(false);
// A per-tenant limit has no seeded row until one is added (PATCH creates it).
let rlTierNames = $state<string[]>([]);
let newTenantLimit = $state({ tier: 'api', tenant: '', window_ms: 60000, max_requests: 1000 });
// God decides whether tenant admins may set their own, tighter limit.
let rlTenantAdmins = $state(false);
// Anyone but god: their own tenant's limits instead of the instance's tables.
type OwnLimit = { windowMs: number; max: number };
let ownLimits = $state<{
  enabled: boolean;
  limits: Array<{ tier: string; instance: OwnLimit | null; own: OwnLimit | null; edit: OwnLimit }>;
} | null>(null);

onMount(async () => {
  try {
    const data = await settingsApi.getAll();
    for (const [k, v] of Object.entries(data)) {
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      if (k in s) (s as any)[k] = v;
    }
    stored = $state.snapshot(s);
    loadError = '';
  } catch (err) {
    // A failed load used to leave the form holding its DECLARED DEFAULTS —
    // app_name 'Zveltio', registration off, a 24-hour session, empty locale and
    // timezone — and nothing said so. The next Save wrote all of that over the
    // instance's real configuration. So the failure is shown, and Save is held
    // shut until the settings have actually been read.
    unitOnly = (err as { status?: number }).status === 403;
    if (!unitOnly) {
      loadError = err instanceof Error ? err.message : m['common.loadFailed']();
      toast.error(loadError);
    }
  } finally {
    loading = false;
  }
  loadRateLimiting();
  loadTenantTz();
  api
    .get<{ source: typeof mailSource }>('/api/settings/email')
    .then((r) => (mailSource = r.source))
    .catch(() => {});
});

// The organization's own time zone — what "today" means for its records. Shown
// to a tenant admin only: the GET answers 403 to anyone else.
let tenantTz = $state<{ timezone: string; effective: string } | null>(null);
let tenantTzSaving = $state(false);

async function loadTenantTz() {
  try {
    const res = await api.get<{ timezone: string | null; effective: string }>(
      '/api/tenants/current/timezone',
    );
    tenantTz = { timezone: res.timezone ?? '', effective: res.effective };
  } catch {
    tenantTz = null;
  }
}

async function saveTenantTz() {
  if (!tenantTz) return;
  if (!isZone(tenantTz.timezone)) {
    toast.error(m['settings.timezoneUnknown']({ value: tenantTz.timezone }));
    return;
  }
  tenantTzSaving = true;
  try {
    const res = await api.put<{ timezone: string | null; effective: string }>(
      '/api/tenants/current/timezone',
      { timezone: tenantTz.timezone.trim() || null },
    );
    tenantTz = { timezone: res.timezone ?? '', effective: res.effective };
    // Every date on the screen is written in it.
    refreshFormat();
    toast.success(m['settings.saved']());
  } catch (err) {
    toast.error(err instanceof Error ? err.message : m['common.saveFailed']());
  } finally {
    tenantTzSaving = false;
  }
}

async function loadRateLimiting() {
  try {
    const res = await api.get<{
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      rate_limits: any[];
      tiers?: string[];
      tenant_admins_may_limit?: boolean;
    }>('/api/admin/rate-limits');
    if (Array.isArray(res?.rate_limits)) rlTiers = res.rate_limits;
    rlTierNames = res?.tiers ?? [];
    rlTenantAdmins = res?.tenant_admins_may_limit === true;
  } catch (err) {
    // Limits are god's; a tenant admin (refused with 403) sees its own
    // tenant's instead. Any other failure is shown as one, not as that view.
    if ((err as { status?: number }).status === 403 && (await loadOwnLimits())) return;
    // A 403 or a 500 read exactly like the pre-migration case — the tier table
    // came back empty and the tab said "no rate limits configured", which is
    // also what a working instance with none looks like.
    rlError = err instanceof Error ? err.message : m['common.loadFailed']();
  }
}

async function loadOwnLimits(): Promise<boolean> {
  try {
    const res = await api.get<{
      enabled: boolean;
      limits: Array<{ tier: string; instance: OwnLimit | null; own: OwnLimit | null }>;
    }>('/api/tenants/current/rate-limits');
    ownLimits = {
      enabled: res.enabled,
      limits: res.limits.map((l) => ({
        ...l,
        edit: l.own ?? l.instance ?? { windowMs: 60000, max: 1000 },
      })),
    };
    return true;
  } catch {
    return false;
  }
}

async function setTenantAdmins(enabled: boolean) {
  try {
    await api.put('/api/admin/rate-limits/tenant-admins', { enabled });
    rlTenantAdmins = enabled;
    toast.success(m['settings.saved']());
  } catch (err) {
    rlTenantAdmins = !enabled;
    toast.error(err instanceof Error ? err.message : m['common.saveFailed']());
  }
}

async function saveOwnLimit(tier: string, edit: OwnLimit | null) {
  rlSaving = tier;
  try {
    if (edit) {
      await api.put(`/api/tenants/current/rate-limits/${tier}`, {
        window_ms: edit.windowMs,
        max_requests: edit.max,
      });
    } else {
      await api.delete(`/api/tenants/current/rate-limits/${tier}`);
    }
    toast.success(m['settings.tierSaved']({ tier }));
    await loadOwnLimits();
  } catch (err) {
    toast.error(err instanceof Error ? err.message : m['common.saveFailed']());
  } finally {
    rlSaving = null;
  }
}

/** The language as `Intl` writes it (`ro_RO` is `ro-RO`); `null` for none it knows. */
function languageOf(text: string | null): string | null {
  const tag = (text ?? '').trim().replaceAll('_', '-');
  if (!tag) return '';
  try {
    return Intl.DateTimeFormat.supportedLocalesOf(tag)[0] ?? null;
  } catch {
    return null;
  }
}

function isZone(text: string | null): boolean {
  const zone = (text ?? '').trim();
  if (!zone) return true;
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

const languages = $derived.by(() => {
  const names = new Intl.DisplayNames([i18n.locale], { type: 'language' });
  return i18n.locales.map((code) => ({ code, name: names.of(code) ?? code }));
});
const zones = Intl.supportedValuesOf('timeZone');

const SESSION = { min: 1, max: 168 };
const languageOk = $derived(languageOf(s.language) !== null);
const zoneOk = $derived(isZone(s.timezone));
// A cleared number input binds null.
const sessionOk = $derived(
  Number.isInteger(s.session_expiry_hours) &&
    s.session_expiry_hours >= SESSION.min &&
    s.session_expiry_hours <= SESSION.max,
);
const sessionRange = $derived(
  m['settings.limits.range']({
    min: String(SESSION.min),
    max: String(SESSION.max),
    default: String(SESSION.max),
  }),
);
/** The first field that cannot be saved: its tab, and what is wrong with it. */
const invalid = $derived.by((): { tab: typeof tab; message: string } | null => {
  if (!languageOk) {
    return { tab: 'general', message: m['settings.languageUnknown']({ value: s.language }) };
  }
  if (!zoneOk) {
    return { tab: 'general', message: m['settings.timezoneUnknown']({ value: s.timezone }) };
  }
  if (!sessionOk) {
    return { tab: 'security', message: `${m['settings.sessionExpiry']()}: ${sessionRange}` };
  }
  return null;
});

async function save() {
  if (invalid) {
    tab = invalid.tab;
    toast.error(invalid.message);
    return;
  }
  s.language = languageOf(s.language) ?? '';
  s.timezone = (s.timezone ?? '').trim();
  saving = true;
  saved = false;
  try {
    const now = $state.snapshot(s);
    const changed = Object.fromEntries(
      Object.entries(now).filter(([k, v]) => v !== stored[k as keyof typeof s]),
    );
    if (Object.keys(changed).length > 0) {
      await settingsApi.updateBulk(changed);
      stored = now;
      mailTest = null;
      // The shell shows the notice and the date format they name.
      refreshFormat();
    }
    if (apiTier && apiLimitEdited) {
      await api.patch('/api/admin/rate-limits/api', {
        window_ms: apiTier.window_ms,
        max_requests: apiTier.max_requests,
      });
      apiLimitEdited = false;
    }
    saved = true;
    toast.success(m['settings.saved']());
    setTimeout(() => (saved = false), 3000);
  } catch (err) {
    toast.error(err instanceof Error ? err.message : m['common.saveFailed']());
  } finally {
    saving = false;
  }
}

async function saveTier(tier: (typeof rlTiers)[number]) {
  rlSaving = tier.key_prefix;
  try {
    await api.patch(`/api/admin/rate-limits/${tier.key_prefix}`, {
      window_ms: tier.window_ms,
      max_requests: tier.max_requests,
      is_active: tier.is_active,
    });
    toast.success(m['settings.tierSaved']({ tier: tier.key_prefix }));
  } catch (err) {
    toast.error(err instanceof Error ? err.message : m['common.saveFailed']());
  } finally {
    rlSaving = null;
  }
}

async function addTenantLimit() {
  const tenant = newTenantLimit.tenant.trim();
  const key = tenant ? `tenant:${newTenantLimit.tier}:${tenant}` : `tenant:${newTenantLimit.tier}`;
  rlSaving = key;
  try {
    await api.patch(`/api/admin/rate-limits/${key}`, {
      window_ms: newTenantLimit.window_ms,
      max_requests: newTenantLimit.max_requests,
      is_active: true,
    });
    toast.success(m['settings.tierSaved']({ tier: key }));
    newTenantLimit.tenant = '';
    await loadRateLimiting();
  } catch (err) {
    toast.error(err instanceof Error ? err.message : m['common.saveFailed']());
  } finally {
    rlSaving = null;
  }
}

function resetDefaults() {
  // Every tier back to its shipped values in one click, with no question asked —
  // the only unguarded destructive action on this screen.
  confirmState = {
    open: true,
    title: m['settings.resetDefaultsTitle'](),
    message: m['settings.resetDefaultsMsg'](),
    confirmLabel: m['settings.resetDefaults'](),
    onconfirm: () => {
      confirmState.open = false;
      doResetDefaults();
    },
  };
}

async function doResetDefaults() {
  rlResetting = true;
  try {
    await api.post('/api/admin/rate-limits/reset', {});
    toast.success(m['settings.rateLimitsReset']());
    await loadRateLimiting();
  } catch (err) {
    toast.error(err instanceof Error ? err.message : m['common.resetFailed']());
  } finally {
    rlResetting = false;
  }
}

const TABS = [
  { id: 'general', label: () => m['settings.tab.general'](), icon: Globe },
  { id: 'branding', label: () => m['settings.tab.branding'](), icon: Palette },
  { id: 'smtp', label: () => m['settings.tab.smtp'](), icon: Mail },
  { id: 'security', label: () => m['settings.tab.security'](), icon: Shield },
  { id: 'rate_limiting', label: () => m['settings.tab.rateLimiting'](), icon: Gauge },
  { id: 'limits', label: () => m['settings.tab.limits'](), icon: SlidersHorizontal },
] as const;
const UNIT_TABS: readonly string[] = ['general', 'branding', 'rate_limiting'];
const tabs = $derived(unitOnly ? TABS.filter((t) => UNIT_TABS.includes(t.id)) : TABS);

let confirmState = $state<{
  open: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  onconfirm: () => void;
}>({ open: false, title: '', message: '', onconfirm: () => {} });
</script>

{#snippet unitZone(zone: { timezone: string; effective: string })}
 <div class="form-control">
 <label class="label" for="setting-tenant-timezone">
 <span class="label-text font-medium">{m['settings.tenantTimezone']()}</span>
 <span class="label-text-alt text-base-content/65">{m['settings.tenantTimezoneHint']({ zone: zone.effective })}</span>
 </label>
 <div class="flex gap-2 items-center">
 <input id="setting-tenant-timezone" class="input font-mono w-64" list="setting-unit-zones" bind:value={zone.timezone} placeholder="Europe/Bucharest" />
 <button type="button" class="btn btn-sm" disabled={tenantTzSaving} onclick={saveTenantTz}>{m['common.save']()}</button>
 </div>
 <datalist id="setting-unit-zones">
 {#each zones as z (z)}<option value={z}></option>{/each}
 </datalist>
 </div>
{/snippet}

<div class="space-y-6">
 <PageHeader title={m['nav.settings']()} subtitle={unitOnly ? m['settings.subtitleUnit']() : m['settings.subtitle']()}>
  {#if tab === 'limits' || unitOnly}
  <!-- The panel, and each of a unit's settings, saves its own fields. -->
  {:else if tab !== 'rate_limiting'}
  <button class="btn {saved ? 'btn-success' : 'btn-primary'} btn-sm" onclick={save} disabled={saving || loading || !!loadError}>
  {#if saving}<LoaderCircle size={16} class="animate-spin" />{:else}<Save size={16} />{/if}
  {saved ? m['settings.savedLabel']() : m['settings.saveSettings']()}
  </button>
  {:else}
  <button class="btn btn-ghost btn-sm" onclick={resetDefaults} disabled={rlResetting}>
  {#if rlResetting}<LoaderCircle size={16} class="animate-spin" />{/if}
  {m['settings.resetDefaults']()}
  </button>
  {/if}
 </PageHeader>

 <div class="tabs tabs-bordered">
 {#each tabs as t (t.id)}
 <button class="tab gap-2 {tab === t.id ? 'tab-active' : ''}" onclick={() => (tab = t.id)}>
 <t.icon size={16} />{t.label()}
 </button>
 {/each}
 {#if !unitOnly}
 <!-- Storage config lives on its own route (its own driver/probe state). -->
 <a class="tab gap-2" href="/admin/settings/storage">{m['nav.storage']()}</a>
 {/if}
 <!-- S3-03: settings.tabs slot — extensions contribute custom tab buttons here.
      Contributions are rendered after the core tabs. -->
 <Slot name="settings.tabs" ctx={{ user: auth.user, activeTab: tab }} />
 </div>

 {#if loading}
 <div class="flex justify-center py-16"><LoaderCircle size={32} class="animate-spin text-primary" /></div>
 {:else if loadError}
 <div role="alert" class="alert alert-error max-w-2xl">
 <span>{m['settings.loadFailedKeepSafe']({ error: loadError })}</span>
 <button class="btn btn-sm btn-ghost" onclick={() => location.reload()}>{m['common.retry']()}</button>
 </div>
 {:else}
 <div class="card bg-base-100 max-w-2xl">
 <div class="card-body space-y-4">
 {#if tab === 'general'}
 {#if unitOnly}
 {#if tenantTz}{@render unitZone(tenantTz)}{:else}<p class="text-sm text-base-content/65">{m['settings.unitRefused']()}</p>{/if}
 {:else}
 <div class="form-control">
 <label class="label" for="setting-app-name"><span class="label-text font-medium">{m['settings.appName']()}</span></label>
 <input id="setting-app-name" class="input" bind:value={s.app_name} placeholder="Zveltio" />
 </div>
 <div class="form-control">
 <label class="label" for="setting-site-url">
 <span class="label-text font-medium">{m['settings.siteUrl']()}</span>
 <span class="label-text-alt text-base-content/65">{m['settings.siteUrlHint']()}</span>
 </label>
 <input id="setting-site-url" class="input font-mono" bind:value={s.site_url} placeholder="https://app.example.com" />
 </div>
 <div class="divider text-xs opacity-75">{m['settings.regional']()}</div>
 <p class="text-xs text-base-content/65 -mt-2 mb-1">{m['settings.dateFormatHint']()}</p>
 <div class="form-control">
 <label class="label" for="setting-language">
 <span class="label-text font-medium">{m['settings.locale']()}</span>
 <span class="label-text-alt text-base-content/65">{m['settings.localeHint']()}</span>
 </label>
 <input id="setting-language" class="input font-mono w-48 {languageOk ? '' : 'input-error'}" list="setting-languages" bind:value={s.language} placeholder="ro" aria-invalid={!languageOk} aria-describedby={languageOk ? undefined : 'setting-language-error'} />
 <datalist id="setting-languages">
 {#each languages as l (l.code)}<option value={l.code}>{l.name}</option>{/each}
 </datalist>
 {#if !languageOk}<p id="setting-language-error" class="text-xs text-error mt-1">{m['settings.languageUnknown']({ value: s.language })}</p>{/if}
 </div>
 <div class="form-control">
 <label class="label" for="setting-timezone">
 <span class="label-text font-medium">{m['settings.timezone']()}</span>
 <span class="label-text-alt text-base-content/65">{m['settings.timezoneHint']()}</span>
 </label>
 <input id="setting-timezone" class="input font-mono w-64 {zoneOk ? '' : 'input-error'}" list="setting-zones" bind:value={s.timezone} placeholder="Europe/Bucharest" aria-invalid={!zoneOk} aria-describedby={zoneOk ? undefined : 'setting-timezone-error'} />
 <datalist id="setting-zones">
 {#each zones as z (z)}<option value={z}></option>{/each}
 </datalist>
 {#if !zoneOk}<p id="setting-timezone-error" class="text-xs text-error mt-1">{m['settings.timezoneUnknown']({ value: s.timezone })}</p>{/if}
 </div>
 {#if tenantTz}{@render unitZone(tenantTz)}{/if}
 <div class="form-control">
 <label class="label" for="setting-date-format"><span class="label-text font-medium">{m['settings.dateFormat']()}</span></label>
 <select id="setting-date-format" class="select w-48" bind:value={s.date_format}>
 <option value="">{m['settings.localeDefault']()}</option>
 <option value="iso">ISO — 2026-07-17</option>
 <option value="eu">EU — 17/07/2026</option>
 <option value="us">US — 07/17/2026</option>
 </select>
 </div>

 <div class="divider"></div>
 <label class="label cursor-pointer justify-start gap-3">
 <input type="checkbox" class="toggle toggle-warning toggle-sm" bind:checked={s.maintenance_mode} />
 <div>
 <p class="label-text font-medium">{m['settings.maintenance']()}</p>
 <p class="text-xs text-base-content/65 whitespace-normal">{m['settings.maintenanceHint']()}</p>
 </div>
 </label>

 {/if}

 {:else if tab === 'branding'}
 {#if !unitOnly}
 <div class="form-control">
 <label class="label" for="setting-logo-url"><span class="label-text font-medium">{m['settings.logoUrl']()}</span></label>
 <input id="setting-logo-url" class="input font-mono" bind:value={s.logo_url} placeholder="https://example.com/logo.svg" />
 {#if s.logo_url}
 <div class="mt-2 p-3 bg-base-300 rounded-lg inline-flex">
 <img src={s.logo_url} alt={m['settings.logoPreview']()} class="h-12 object-contain" />
 </div>
 {/if}
 </div>
 <div class="divider"></div>
 {/if}
 <ThemeEditor />

 {:else if tab === 'smtp'}
 <div class="alert alert-info text-sm py-2">
 <span>{m['settings.smtpHint']()}</span>
 </div>
 {#if mailSource === 'environment'}
 <div class="alert alert-warning text-sm py-2" role="status">
 <span>{m['settings.smtpFromEnv']()}</span>
 </div>
 {/if}
 <div class="grid grid-cols-2 gap-4">
 <div class="form-control">
 <label class="label" for="setting-smtp-host"><span class="label-text font-medium">{m['common.col.host']()}</span></label>
 <input id="setting-smtp-host" class="input font-mono" bind:value={s.smtp_host} placeholder="smtp.gmail.com" />
 </div>
 <div class="form-control">
 <label class="label" for="setting-smtp-port"><span class="label-text font-medium">{m['common.col.port']()}</span></label>
 <input id="setting-smtp-port" type="number" class="input" bind:value={s.smtp_port} placeholder="587" />
 </div>
 </div>
 <div class="grid grid-cols-2 gap-4">
 <div class="form-control">
 <label class="label" for="setting-smtp-user"><span class="label-text font-medium">{m['common.col.username']()}</span></label>
 <input id="setting-smtp-user" class="input font-mono" bind:value={s.smtp_user} placeholder="user@example.com" />
 </div>
 <div class="form-control">
 <label class="label" for="setting-smtp-pass"><span class="label-text font-medium">{m['auth.password']()}</span></label>
 <div class="relative">
 {#if showSmtpPass}
 <input id="setting-smtp-pass" class="input w-full pr-10 font-mono" bind:value={s.smtp_pass} />
 {:else}
 <input id="setting-smtp-pass" type="password" class="input w-full pr-10 font-mono" bind:value={s.smtp_pass} />
 {/if}
 <button type="button" class="absolute right-2 top-1/2 -translate-y-1/2 btn btn-ghost btn-xs"
 onclick={() => (showSmtpPass = !showSmtpPass)}>
 {#if showSmtpPass}<EyeOff size={14} />{:else}<Eye size={14} />{/if}
 </button>
 </div>
 </div>
 </div>
 <div class="form-control">
 <label class="label" for="setting-smtp-from"><span class="label-text font-medium">{m['settings.fromAddress']()}</span></label>
 <input id="setting-smtp-from" class="input font-mono" bind:value={s.smtp_from} placeholder="noreply@example.com" />
 </div>
 <label class="label cursor-pointer justify-start gap-3">
 <input type="checkbox" class="toggle toggle-sm" bind:checked={s.smtp_secure} />
 <span class="label-text">{m['settings.useTls']()}</span>
 </label>
 <div class="flex flex-wrap items-center gap-3">
 <button type="button" class="btn btn-sm" onclick={testMail} disabled={mailTesting || mailUnsaved}>
 {#if mailTesting}<span class="loading loading-spinner loading-xs"></span>{:else}<Mail size={14} />{/if}
 {m['settings.mailTest']()}
 </button>
 <span class="text-xs text-base-content/65">{mailUnsaved ? m['settings.mailTestUnsaved']() : m['settings.mailTestHint']()}</span>
 </div>
 {#if mailTest && !mailUnsaved}
 <div class={['alert text-sm py-2', mailTest.ok ? 'alert-success' : 'alert-error']} role={mailTest.ok ? 'status' : 'alert'}>
 <span class="break-words">{mailTest.message}</span>
 </div>
 {/if}
 <AccountMailsPanel />

 {:else if tab === 'security'}
 <label class="label cursor-pointer justify-start gap-3">
 <input type="checkbox" class="toggle toggle-primary toggle-sm" bind:checked={s.registration_enabled} />
 <div>
 <p class="label-text font-medium">{m['settings.allowSignup']()}</p>
 <p class="text-xs text-base-content/65 whitespace-normal">{m['settings.signupHint']()}</p>
 </div>
 </label>
 <label class="label cursor-pointer justify-start gap-3">
 <input type="checkbox" class="toggle toggle-primary toggle-sm" bind:checked={s.two_factor_enabled} />
 <div>
 <p class="label-text font-medium">{m['settings.enable2fa']()}</p>
 <p class="text-xs text-base-content/65 whitespace-normal">{m['settings.enable2faHint']()}</p>
 </div>
 </label>
 <label class="label cursor-pointer justify-start gap-3">
 <input type="checkbox" class="toggle toggle-primary toggle-sm" bind:checked={s.breached_password_check} />
 <div>
 <p class="label-text font-medium">{m['settings.breachedCheck']()}</p>
 <p class="text-xs text-base-content/65 whitespace-normal">{m['settings.breachedCheckHint']()}</p>
 </div>
 </label>
 <label class="label cursor-pointer justify-start gap-3">
 <input type="checkbox" class="toggle toggle-primary toggle-sm" bind:checked={s.email_code_sign_in} />
 <div>
 <p class="label-text font-medium">{m['settings.emailCode']()}</p>
 <p class="text-xs text-base-content/65 whitespace-normal">{m['settings.emailCodeHint']()}</p>
 </div>
 </label>
 <div class="form-control">
 <label class="label" for="setting-session-expiry"><span class="label-text font-medium">{m['settings.sessionExpiry']()}</span></label>
 <input id="setting-session-expiry" type="number" class="input w-36 {sessionOk ? '' : 'input-error'}" bind:value={s.session_expiry_hours} min={SESSION.min} max={SESSION.max} aria-invalid={!sessionOk} aria-describedby="setting-session-expiry-hint" />
 <p id="setting-session-expiry-hint" class="text-xs mt-1 {sessionOk ? 'text-base-content/65' : 'text-error'}">{sessionRange}</p>
 </div>
 {#if apiTier}
 <div class="form-control">
 <label class="label" for="setting-rate-limit"><span class="label-text font-medium">{m['settings.rateLimit']()}</span></label>
 <input
 id="setting-rate-limit"
 type="number"
 class="input w-36"
 value={Math.round((apiTier.max_requests * 60000) / apiTier.window_ms)}
 onchange={(e) => {
 const perMinute = e.currentTarget.valueAsNumber;
 if (!(perMinute >= 1)) return;
 apiTier.max_requests = perMinute;
 apiTier.window_ms = 60000;
 apiLimitEdited = true;
 }}
 min="1"
 max="100000"
 />
 </div>
 {/if}

 {:else if tab === 'limits'}
 <LimitsPanel />

 {:else if tab === 'rate_limiting'}
 <p class="text-sm text-base-content/65 mb-4">
 {m['settings.rateLimitIntro']()}
 </p>

 {#if ownLimits}
 <h3 class="font-semibold text-sm">{m['settings.ownLimitTitle']()}</h3>
 {#if !ownLimits.enabled}
 <p class="text-sm text-base-content/65 py-4">{m['settings.ownLimitDisabled']()}</p>
 {:else}
 <p class="text-xs text-base-content/65 mb-2">{m['settings.ownLimitHint']()}</p>
 <div class="overflow-x-auto">
 <table class="table table-sm">
 <thead>
 <tr>
 <th>{m['settings.tier']()}</th>
 <th>{m['settings.ownLimitInstance']()}</th>
 <th>{m['settings.window']()}</th>
 <th>{m['settings.maxRequests']()}</th>
 <th></th>
 </tr>
 </thead>
 <tbody>
 {#each ownLimits.limits as l}
 <tr>
 <td><span class="font-mono font-semibold text-xs">{l.tier}</span></td>
 <td class="font-mono text-xs">
 {l.instance ? `${l.instance.max} / ${l.instance.windowMs} ms` : m['settings.ownLimitNone']()}
 </td>
 <td>
 <input type="number" class="input input-sm input-bordered w-24 font-mono text-xs" aria-label={m['settings.window']()} bind:value={l.edit.windowMs} min="1000" max="3600000" step="1000" />
 </td>
 <td>
 <input type="number" class="input input-sm input-bordered w-24 font-mono text-xs" aria-label={m['settings.maxRequests']()} bind:value={l.edit.max} min="1" max="100000" />
 </td>
 <td class="flex gap-1">
 <button class="btn btn-xs btn-primary" aria-label={m['common.save']()} onclick={() => saveOwnLimit(l.tier, l.edit)} disabled={rlSaving === l.tier}>
 <Save size={12} />
 </button>
 {#if l.own}
 <button class="btn btn-xs btn-ghost" onclick={() => saveOwnLimit(l.tier, null)} disabled={rlSaving === l.tier}>
 {m['common.remove']()}
 </button>
 {/if}
 </td>
 </tr>
 {/each}
 </tbody>
 </table>
 </div>
 {/if}
 {:else if rlError}
 <div role="alert" class="alert alert-error text-sm"><span>{rlError}</span></div>
 {:else if rlTiers.length === 0}
 <p class="text-sm text-base-content/65 text-center py-8">{m['settings.noRateLimits']()}</p>
 {:else}
 <div class="overflow-x-auto">
 <table class="table table-sm">
 <thead>
 <tr>
 <th>{m['settings.tier']()}</th>
 <th>{m['settings.window']()}</th>
 <th>{m['settings.maxRequests']()}</th>
 <th>{m['common.col.active']()}</th>
 <th></th>
 </tr>
 </thead>
 <tbody>
 {#each rlTiers as tier}
 <tr>
 <td>
 <span class="font-mono font-semibold text-xs">{tier.key_prefix}</span>
 {#if tier.description}
 <p class="text-xs text-base-content/65 mt-0.5 max-w-45">{tier.description}</p>
 {/if}
 </td>
 <td>
 <div class="flex items-center gap-1">
 <input
 type="number"
 class="input input-sm input-bordered w-20 font-mono text-xs"
 bind:value={tier.window_ms}
 min="1000"
 max="3600000"
 step="1000"
 />
 <span class="text-xs text-base-content/65">ms</span>
 </div>
 </td>
 <td>
 <input
 type="number"
 class="input input-sm input-bordered w-24 font-mono text-xs"
 bind:value={tier.max_requests}
 min="1"
 max="100000"
 />
 </td>
 <td>
 <input
 type="checkbox"
 class="toggle toggle-xs toggle-success"
 bind:checked={tier.is_active}
 />
 </td>
 <td>
 <button
 class="btn btn-xs btn-primary"
 onclick={() => saveTier(tier)}
 disabled={rlSaving === tier.key_prefix}
 >
 {#if rlSaving === tier.key_prefix}
 <LoaderCircle size={12} class="animate-spin" />
 {:else}
 <Save size={12} />
 {/if}
 </button>
 </td>
 </tr>
 {/each}
 </tbody>
 </table>
 </div>

 <div class="mt-6">
 <label class="flex items-start gap-2 cursor-pointer">
 <input
 type="checkbox"
 class="toggle toggle-sm toggle-primary mt-0.5"
 checked={rlTenantAdmins}
 onchange={(e) => setTenantAdmins(e.currentTarget.checked)}
 />
 <span>
 <span class="font-semibold text-sm">{m['settings.tenantAdminsMayLimit']()}</span>
 <span class="block text-xs text-base-content/65">{m['settings.tenantAdminsMayLimitHint']()}</span>
 </span>
 </label>
 </div>

 <div class="mt-6">
 <h3 class="font-semibold text-sm">{m['settings.tenantLimitTitle']()}</h3>
 <p class="text-xs text-base-content/65 mb-2">{m['settings.tenantLimitHint']()}</p>
 <div class="flex flex-wrap items-end gap-2">
 <select class="select select-sm" aria-label={m['settings.tier']()} bind:value={newTenantLimit.tier}>
 {#each rlTierNames as t}
 <option value={t}>{t}</option>
 {/each}
 </select>
 <input
 class="input input-sm input-bordered w-80 font-mono text-xs"
 placeholder={m['settings.tenantLimitTenant']()}
 aria-label={m['settings.tenantLimitTenant']()}
 bind:value={newTenantLimit.tenant}
 />
 <input
 type="number"
 class="input input-sm input-bordered w-24 font-mono text-xs"
 aria-label={m['settings.window']()}
 bind:value={newTenantLimit.window_ms}
 min="1000"
 max="3600000"
 step="1000"
 />
 <input
 type="number"
 class="input input-sm input-bordered w-24 font-mono text-xs"
 aria-label={m['settings.maxRequests']()}
 bind:value={newTenantLimit.max_requests}
 min="1"
 max="100000"
 />
 <button class="btn btn-sm btn-primary" onclick={addTenantLimit} disabled={rlSaving !== null}>
 {m['settings.tenantLimitAdd']()}
 </button>
 </div>
 </div>
 {/if}

  {/if}
 </div>
 </div>
 {/if}
</div>

<ConfirmModal
  open={confirmState.open}
  title={confirmState.title}
  message={confirmState.message}
  confirmLabel={confirmState.confirmLabel ?? m['common.confirm']()}
  onconfirm={confirmState.onconfirm}
  oncancel={() => (confirmState.open = false)}
/>
