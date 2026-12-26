/**
 * What PostGIS answers for a `geometry` column, as the GeoJSON it was written
 * as. A plain SELECT answers the column's text form: EWKB in hexadecimal.
 */

type Position = number[];
export interface GeoJson {
  type: string;
  coordinates?: unknown;
  geometries?: GeoJson[];
}

const Z = 0x80000000;
const M = 0x40000000;
const SRID = 0x20000000;

class Reader {
  private at = 0;
  private little = true;
  private readonly view: DataView;

  constructor(hex: string) {
    const bytes = Buffer.from(hex, 'hex');
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  private uint(): number {
    const n = this.view.getUint32(this.at, this.little);
    this.at += 4;
    return n;
  }

  private position(flags: number): Position {
    const size = 2 + (flags & Z ? 1 : 0) + (flags & M ? 1 : 0);
    const all = Array.from({ length: size }, (_, i) =>
      this.view.getFloat64(this.at + i * 8, this.little),
    );
    this.at += size * 8;
    // GeoJSON has no measure.
    return flags & Z ? all.slice(0, 3) : all.slice(0, 2);
  }

  private list<T>(one: () => T): T[] {
    return Array.from({ length: this.uint() }, one);
  }

  geometry(): GeoJson {
    this.little = this.view.getUint8(this.at++) === 1;
    const word = this.uint();
    if (word & SRID) this.at += 4;
    const line = () => this.list(() => this.position(word));
    const parts = () => this.list(() => this.geometry().coordinates);
    switch (word & 0x1fffffff) {
      case 1: {
        const at = this.position(word);
        // An empty point is a point of NaNs.
        return { type: 'Point', coordinates: at.some(Number.isNaN) ? [] : at };
      }
      case 2:
        return { type: 'LineString', coordinates: line() };
      case 3:
        return { type: 'Polygon', coordinates: this.list(line) };
      case 4:
        return { type: 'MultiPoint', coordinates: parts() };
      case 5:
        return { type: 'MultiLineString', coordinates: parts() };
      case 6:
        return { type: 'MultiPolygon', coordinates: parts() };
      case 7:
        return { type: 'GeometryCollection', geometries: this.list(() => this.geometry()) };
      default:
        throw new RangeError('no GeoJSON form');
    }
  }
}

/**
 * The value as GeoJSON. One that is not a column's text form (a value just
 * written), and a shape GeoJSON has no name for (a curve, a surface), is
 * answered as it is.
 */
export function geometryToGeoJson(value: unknown): unknown {
  if (typeof value !== 'string' || !/^(?:[0-9A-F]{2})+$/i.test(value)) return value;
  try {
    return new Reader(value).geometry();
  } catch (err) {
    if (err instanceof RangeError) return value;
    throw err;
  }
}
