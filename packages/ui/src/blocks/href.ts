import { safeHref } from '@zveltio/sdk/page';

// The link checks are the page model's (`@zveltio/sdk/page`), so every
// renderer draws a block's links through the same rule.
export { safeFrameSrc, safeHref } from '@zveltio/sdk/page';

export type LinkVariant = 'primary' | 'secondary' | 'neutral' | 'default' | 'ghost' | 'link';

const VARIANTS: Record<LinkVariant, string> = {
  primary: 'btn btn-primary',
  secondary: 'btn btn-secondary',
  neutral: 'btn btn-neutral',
  default: 'btn',
  ghost: 'btn btn-ghost',
  link: 'btn btn-link',
};

export const linkClass = (v: unknown): string =>
  typeof v === 'string' && Object.hasOwn(VARIANTS, v)
    ? VARIANTS[v as LinkVariant]
    : VARIANTS.primary;
