/**
 * The compressed copies the build puts beside the interfaces' files (`x.js.br`,
 * `x.js.gz`), sent to a browser that takes them. Studio's first visit is a third of
 * the bytes, whatever stands in front of the engine, and a proxy that compresses
 * leaves an answer that already is. Made at build time, so a request costs nothing.
 *
 * Only the hashed files, which hold no secret and never change under their name:
 * an API answer stays uncompressed, as its size would tell of a secret in it.
 */

const COPIES = [
  ['br', '.br'],
  ['gzip', '.gz'],
] as const;

/** Whether an `Accept-Encoding` header takes `encoding`: named, and not at `q=0`. */
export function accepts(header: string, encoding: string): boolean {
  const named = header
    .toLowerCase()
    .split(',')
    .map((part) => part.trim().split(/\s*;\s*/))
    .find(([name]) => name === encoding);
  return named !== undefined && !named.slice(1).some((p) => /^q=0(\.0*)?$/.test(p));
}

/** The copy of `path` to send for this `Accept-Encoding`, or null for the file itself. */
export async function precompressed(
  path: string,
  acceptEncoding: string | undefined,
): Promise<{ file: ReturnType<typeof Bun.file>; encoding: string } | null> {
  if (!acceptEncoding || !path.replace(/\\/g, '/').includes('/_app/immutable/')) return null;
  for (const [encoding, suffix] of COPIES) {
    if (!accepts(acceptEncoding, encoding)) continue;
    const file = Bun.file(path + suffix);
    if (await file.exists()) return { file, encoding };
  }
  return null;
}
