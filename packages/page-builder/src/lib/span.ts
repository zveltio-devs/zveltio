import { type Block, type Breakpoint, spanKey } from '@zveltio/sdk/page';

/** The gap of a container, as whole class names. */
export const GAP: Record<string, string> = { none: 'gap-0', sm: 'gap-2', md: 'gap-4', lg: 'gap-8' };

/** Tailwind needs whole class names; `col-span-${n}` is never generated. */
const SPAN: Record<number, string> = {
  1: 'col-span-1',
  2: 'col-span-2',
  3: 'col-span-3',
  4: 'col-span-4',
  5: 'col-span-5',
  6: 'col-span-6',
  7: 'col-span-7',
  8: 'col-span-8',
  9: 'col-span-9',
  10: 'col-span-10',
  11: 'col-span-11',
  12: 'col-span-12',
};

/**
 * The width to DRAW at, for the size being previewed.
 *
 * Falls back the way the published page falls back — desktop to tablet, tablet
 * to the phone default — so switching device in the editor shows what a
 * visitor on that device would actually see, including inherited widths.
 */
export function spanClass(block: Block, device: Breakpoint): string {
  const at = (bp: Breakpoint) => Number(block[spanKey(bp)]);
  const chain =
    device === 'desktop'
      ? [at('desktop'), at('tablet')]
      : device === 'tablet'
        ? [at('tablet')]
        : [at('base'), 12];
  const n = chain.find((v) => SPAN[v]) ?? 12;
  return SPAN[n];
}
