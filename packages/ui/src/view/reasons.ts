/**
 * A JSON Pointer as a person reads it: `/meta~1tags/0` → `meta/tags/0`. RFC
 * 6901 escapes `/` as `~1` and `~` as `~0` inside a segment; `~1` is undone
 * first, so `~01` stays the literal `~1` it encodes.
 */
export function pointerPath(pointer: string): string {
  return pointer
    .slice(1)
    .split('/')
    .map((s) => s.replaceAll('~1', '/').replaceAll('~0', '~'))
    .join('/');
}

/**
 * `detail` with the reasons the envelope's `errors` carries: one
 * `{ pointer, detail }` per failure (ADR 0072), `pointer` a JSON Pointer into
 * the request body (`/title`, `/records/2/title` in a bulk write, `""` for the
 * body as a whole). Without them the toast said "Bad Request" and never which
 * field, row or why. `named` turns a path into what the reader knows it by.
 */
const MAX_SHOWN = 10;
export function withReasons(
  detail: unknown,
  errors: unknown,
  named: (path: string) => string = (path) => path,
): string {
  const reasons = Array.isArray(errors)
    ? errors
        .map((x) => {
          const e = x as { pointer?: unknown; detail?: unknown } | null;
          if (typeof e?.detail !== 'string') return null;
          const at = typeof e.pointer === 'string' ? pointerPath(e.pointer) : '';
          return at ? `${named(at)}: ${e.detail}` : e.detail;
        })
        .filter((r): r is string => !!r && r !== detail)
    : [];
  // An import can name a hundred rows: the first ones say what is wrong.
  if (reasons.length > MAX_SHOWN) reasons.splice(MAX_SHOWN, reasons.length, '…');
  const head = typeof detail === 'string' ? detail : '';
  if (reasons.length === 0) return head;
  return head ? `${head}: ${reasons.join('; ')}` : reasons.join('; ');
}
