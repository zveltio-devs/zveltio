/** Schemes a browser runs or renders in place: a link to one is code, not an address. */
const SCRIPT_SCHEMES = new Set(['javascript:', 'vbscript:', 'data:']);

/** Whether `value` is an absolute address a page may link to; the `url` field type and rule. */
export function isLinkUrl(value: unknown): boolean {
  // The parser drops what a browser would (blanks, tabs, letter case) before the scheme is read.
  return (
    typeof value === 'string' && URL.canParse(value) && !SCRIPT_SCHEMES.has(new URL(value).protocol)
  );
}
