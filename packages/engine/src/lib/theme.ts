/**
 * A theme is data (ADR 0007): a few daisyUI 5 tokens, stored per instance
 * (`zv_settings.theme`) or per tenant (`zv_tenants.settings.theme`) and applied
 * as CSS variables by `@zveltio/ui/theme` when a page loads.
 *
 * Every value lands in a style attribute of a page anyone can open, so each one
 * is a colour, a length or a name from a fixed list — never free text. A value
 * that could close its declaration (`red;background:url(…)`) is refused here,
 * at write, and dropped again by the kit at render.
 *
 * Every text pair must read (ADR 0076 decision 2): `themeContrast` refuses a
 * theme whose `X-content` on `X` is below WCAG AA and reports the advised pairs
 * that are, on both palettes.
 */

import {
  checkTheme,
  COLOR_PATTERN,
  LENGTH_PATTERN,
  THEME_COLORS,
  type ThemeContrastIssue,
} from '@zveltio/sdk/theme';
import { sql } from 'kysely';
import { z } from 'zod';
import type { Database } from '../db/index.js';
import { type FieldError, problem } from './problem.js';

export { THEME_COLORS };

// The patterns are `@zveltio/sdk/theme`'s (ADR 0076 decision 3), which
// `@zveltio/ui` re-checks at render.
const color = z.string().regex(COLOR_PATTERN);
const length = z.string().regex(LENGTH_PATTERN);

const colors = z
  .object(Object.fromEntries(THEME_COLORS.map((k) => [k, color.optional()])))
  .strict()
  .optional();

export const themeSchema = z
  .object({
    scheme: z.enum(['light', 'dark']).optional(),
    /** The light palette. */
    colors,
    /** The dark palette (ADR 0076 decision 1). An older engine refuses it. */
    dark: z.object({ colors }).strict().optional(),
    radius: z
      .object({ selector: length.optional(), field: length.optional(), box: length.optional() })
      .strict()
      .optional(),
    border: length.optional(),
    font: z.enum(['system', 'sans', 'serif', 'mono']).optional(),
    density: z.enum(['compact', 'normal', 'comfortable']).optional(),
  })
  .strict();

export type Theme = z.infer<typeof themeSchema>;

/** A stored theme, or null when absent or no longer valid. */
export function parseTheme(raw: unknown): Theme | null {
  let value = raw;
  // Bun.SQL may hand jsonb back as its text (see lib/jsonb.ts).
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  const parsed = themeSchema.safeParse(value);
  return value != null && parsed.success ? parsed.data : null;
}

/**
 * The tenant's theme where it set one, else the instance's; null when neither is
 * valid. A theme is one unit: a tenant's replaces the instance's whole, so `{}`
 * means daisyUI's defaults, not "inherit".
 */
export async function effectiveTheme(db: Database, tenantId: string | null): Promise<Theme | null> {
  const r = await sql<{ tenant: unknown; instance: unknown }>`
    SELECT
      (SELECT settings->'theme' FROM zv_tenants WHERE id = ${tenantId}::uuid) AS tenant,
      (SELECT value FROM zv_settings WHERE key = 'theme') AS instance
  `.execute(db);
  return parseTheme(r.rows[0]?.tenant) ?? parseTheme(r.rows[0]?.instance);
}

function contrastEntry(at: string, issue: ThemeContrastIssue): FieldError {
  return {
    pointer: at + issue.path,
    detail: `${issue.foreground} on ${issue.background} reads ${issue.ratio}:1; text needs ${issue.min}:1 (WCAG AA)`,
    code: 'contrast_too_low',
  };
}

/**
 * The contrast rule at write (ADR 0076 decision 2), for a theme that passed
 * `themeSchema`. `at` is the theme's JSON Pointer in the request body
 * (`/value`, `/theme`), so each entry points at the text colour to change.
 * Throws 422 `theme.contrast_too_low` naming every required pair below AA;
 * returns the advised pairs below AA, which the write accepts and reports.
 */
export function themeContrast(theme: Theme | null, at: string): FieldError[] {
  const { errors, warnings } = checkTheme(theme);
  if (errors.length > 0)
    throw problem(
      'theme.contrast_too_low',
      422,
      'Text in this theme does not read on its colour: each X-content on X needs 4.5:1.',
      errors.map((e) => contrastEntry(at, e)),
    );
  return warnings.map((w) => contrastEntry(at, w));
}
