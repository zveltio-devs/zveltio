/**
 * Named values that may hold a credential (a webhook's custom headers, an edge
 * function's variables): answered masked, and a mask sent back means "unchanged".
 */

/** What a masked value reads as on the wire, and what must never be stored. */
export const MASK = '••••••••';

/** `values` as an answer shows them: the names, and the values `open` allows. */
export function maskValues(
  values: Record<string, string> | null | undefined,
  open: (name: string) => boolean,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(values ?? {}).map(([name, value]) => [name, open(name) ? value : MASK]),
  );
}

/**
 * What to store for `sent`: a masked value is the stored one of that name.
 * Answers the name when there is none, as after a rename: the mask itself would
 * be stored in its place.
 */
export function unmaskValues(
  sent: Record<string, string>,
  stored: Record<string, string> | null | undefined,
): { values: Record<string, string> } | { unknown: string } {
  const values: Record<string, string> = {};
  for (const [name, value] of Object.entries(sent)) {
    if (value !== MASK) {
      values[name] = value;
    } else if (stored && Object.hasOwn(stored, name)) {
      values[name] = stored[name]!;
    } else {
      return { unknown: name };
    }
  }
  return { values };
}
