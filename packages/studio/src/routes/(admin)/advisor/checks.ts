/** What the engine's Advisor answers (lib/advisor.ts), and where each check is repaired. */

export type AdvisorLevel = 'critical' | 'warning' | 'info';

export interface AdvisorItem {
  id: string;
  /** Empty where the finding is about the instance itself. */
  label: string;
  detail?: Record<string, string | number | string[] | null> | null;
  tenant?: string | null;
  accepted: boolean;
}

export interface AdvisorFinding {
  check: string;
  level: AdvisorLevel;
  open: number;
  total: number;
  items: AdvisorItem[];
}

export interface AdvisorReport {
  ranAt: string;
  findings: AdvisorFinding[];
  failed: { check: string; error: string }[];
}

/** The page of the repair, by check; the index checks are repaired in place. */
export const REPAIR: Record<string, string> = {
  public_change: 'permissions',
  public_create: 'permissions',
  public_read: 'permissions',
  public_function: 'developer/edge-functions',
  public_extension_route: 'marketplace',
  registration_open: 'settings',
  audit_row_missing: 'audit',
  backup_missing: 'backup',
  backup_failed: 'backup',
  backup_on_this_machine_only: 'backup',
  key_passes_row_rules: 'api-keys',
  key_old: 'api-keys',
  key_unused: 'api-keys',
  webhook_failing: 'webhooks',
  admin_without_second_factor: 'users',
  person_without_second_factor: 'users',
  account_idle: 'users',
};
