/**
 * ZIP archives with nothing but the web platform: what `writeXlsx` and
 * `readXlsx` stand on, since a workbook is itself an archive.
 */

/** One file of an archive; text is written as UTF-8. */
export type ZipEntry = { name: string; bytes: Uint8Array | string };

const CRC = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});
function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) c = (CRC[(c ^ b) & 0xff] as number) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const streamOf = (bytes: Uint8Array) => new Blob([bytes as Uint8Array<ArrayBuffer>]).stream();
const deflate = async (bytes: Uint8Array) =>
  new Uint8Array(
    await new Response(
      streamOf(bytes).pipeThrough(new CompressionStream('deflate-raw')),
    ).arrayBuffer(),
  );

/** The archive of `entries`, dated `on` (`YYYY-MM-DD`). Names are UTF-8. */
export async function zip(entries: ZipEntry[], on: string): Promise<Uint8Array> {
  const [y, m, d] = on.split('-').map(Number) as [number, number, number];
  const dos = ((y - 1980) << 9) | (m << 5) | d;
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let at = 0;
  const push = (to: Uint8Array[], size: number, name: Uint8Array, fill: (v: DataView) => void) => {
    const head = new Uint8Array(size + name.length);
    fill(new DataView(head.buffer));
    head.set(name, size);
    to.push(head);
    return head.length;
  };
  for (const e of entries) {
    const name = new TextEncoder().encode(e.name);
    const raw = typeof e.bytes === 'string' ? new TextEncoder().encode(e.bytes) : e.bytes;
    const packed = await deflate(raw);
    // What does not get smaller (an archive in the archive) is kept as it is.
    const stored = packed.length >= raw.length;
    const data = stored ? raw : packed;
    const common = (v: DataView, o: number) => {
      v.setUint16(o, 20, true);
      v.setUint16(o + 2, 0x0800, true);
      v.setUint16(o + 4, stored ? 0 : 8, true);
      v.setUint16(o + 8, dos, true);
      v.setUint32(o + 10, crc32(raw), true);
      v.setUint32(o + 14, data.length, true);
      v.setUint32(o + 18, raw.length, true);
      v.setUint16(o + 22, name.length, true);
    };
    const offset = at;
    at += push(parts, 30, name, (v) => {
      v.setUint32(0, 0x04034b50, true);
      common(v, 4);
    });
    parts.push(data);
    at += data.length;
    push(central, 46, name, (v) => {
      v.setUint32(0, 0x02014b50, true);
      v.setUint16(4, 20, true);
      common(v, 6);
      v.setUint32(42, offset, true);
    });
  }
  const size = central.reduce((s, c) => s + c.length, 0);
  const end = new Uint8Array(22);
  const v = new DataView(end.buffer);
  v.setUint32(0, 0x06054b50, true);
  v.setUint16(8, entries.length, true);
  v.setUint16(10, entries.length, true);
  v.setUint32(12, size, true);
  v.setUint32(16, at, true);
  const out = new Uint8Array(at + size + 22);
  let o = 0;
  for (const p of [...parts, ...central, end]) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** An archive that is not one, is damaged, or is larger unpacked than the caller allows. */
export class ZipError extends Error {
  override name = 'ZipError';
}

/** `bytes` unpacked, stopped as soon as it passes `limit`: a small archive can hold a huge file. */
async function inflate(bytes: Uint8Array, limit: number): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let size = 0;
  const reader = streamOf(bytes).pipeThrough(new DecompressionStream('deflate-raw')).getReader();
  for (;;) {
    const { done, value } = await reader.read().catch(() => {
      throw new ZipError('The archive is damaged.');
    });
    if (done) break;
    size += value.length;
    if (size > limit) {
      await reader.cancel().catch(() => undefined);
      throw new ZipError('The archive is too large unpacked.');
    }
    parts.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/**
 * The files of an archive by name, each unpacked when it is asked for.
 * `maxBytes` bounds everything one archive may unpack to, in all.
 */
export function unzip(
  bytes: Uint8Array,
  maxBytes: number,
): { names: string[]; read(name: string): Promise<Uint8Array | null> } {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = bytes.length - 22;
  const stop = Math.max(0, end - 0xffff);
  while (end >= stop && v.getUint32(end, true) !== 0x06054b50) end--;
  if (end < stop) throw new ZipError('Not a ZIP archive.');
  const files = new Map<string, { method: number; packed: number; at: number }>();
  let left = maxBytes;
  try {
    let at = v.getUint32(end + 16, true);
    for (let n = v.getUint16(end + 10, true); n > 0; n--) {
      if (v.getUint32(at, true) !== 0x02014b50) throw new RangeError();
      const nameLength = v.getUint16(at + 28, true);
      const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength));
      files.set(name, {
        method: v.getUint16(at + 10, true),
        packed: v.getUint32(at + 20, true),
        at: v.getUint32(at + 42, true),
      });
      at += 46 + nameLength + v.getUint16(at + 30, true) + v.getUint16(at + 32, true);
    }
  } catch {
    throw new ZipError('The archive is damaged.');
  }
  return {
    names: [...files.keys()],
    async read(name) {
      const f = files.get(name);
      if (!f) return null;
      if (f.at + 30 > bytes.length || v.getUint32(f.at, true) !== 0x04034b50)
        throw new ZipError('The archive is damaged.');
      const from = f.at + 30 + v.getUint16(f.at + 26, true) + v.getUint16(f.at + 28, true);
      const data = bytes.subarray(from, from + f.packed);
      if (data.length !== f.packed) throw new ZipError('The archive is damaged.');
      if (f.method !== 0 && f.method !== 8)
        throw new ZipError('The archive uses a compression this cannot read.');
      if (f.method === 0 && data.length > left)
        throw new ZipError('The archive is too large unpacked.');
      const out = f.method === 0 ? data : await inflate(data, left);
      left -= out.length;
      return out;
    },
  };
}
