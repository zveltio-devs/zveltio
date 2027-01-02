import {
  COMPUTED_RESULTS,
  computedResult,
  DEFAULT_DIMENSIONS,
  type FieldTypeRegistry,
  vectorDimensions,
  vectorRefusal,
} from '../lib/data/index.js';
import { isLinkUrl } from '../lib/url-value.js';
import { geometryToGeoJson } from './geometry.js';

/**
 * Does this value already hold a password hash?
 *
 * Used to keep a re-submitted hash from being hashed a second time. The check
 * used to be `startsWith('$2')` — the bcrypt prefix — while `Bun.password.hash`
 * has always produced argon2id (`$argon2id$…`), so it never once matched what
 * this field actually stores. Every hash is in PHC string format, so match the
 * algorithms we can emit rather than one prefix.
 */
function isPasswordHash(v: string): boolean {
  return /^\$(argon2(i|d|id)|2[aby]?|scrypt)\$/.test(v);
}

/**
 * A numeric value as Postgres should receive it. `Number()` rounds an integer
 * past 2^53 and a decimal past 15 significant digits, so a decimal string that
 * would lose digits is passed through untouched for Postgres to parse exactly.
 * Every other value keeps the number coercion, so validation rules still
 * compare numbers.
 */
function exactNumber(v: unknown, integer: boolean): unknown {
  if (v === '' || v === null || v === undefined) return null;
  if (typeof v === 'string') {
    const t = v.trim();
    if (integer ? /^-?\d+$/.test(t) : /^-?\d+(\.\d+)?$/.test(t)) {
      const significant = t
        .replace(/^-/, '')
        .replace('.', '')
        .replace(/^0+/, '')
        .replace(/0+$/, '');
      const exact = integer ? Number.isSafeInteger(Number(t)) : significant.length <= 15;
      return exact ? Number(t) : t;
    }
  }
  return integer ? Math.trunc(Number(v)) : Number(v);
}

/**
 * Why `v` is not a number, or null. `Number()` alone turns `true` into 1, `[]`
 * into 0 and a word into NaN, which a `numeric` column stores.
 */
function numberRefusal(v: unknown, integer = false): string | null {
  if (v === null || v === undefined || v === '') return null;
  const n =
    typeof v === 'number' || typeof v === 'bigint' || (typeof v === 'string' && v.trim() !== '')
      ? Number(v)
      : Number.NaN;
  if (!Number.isFinite(n)) return integer ? 'Must be an integer' : 'Must be a number';
  return integer && !Number.isInteger(n) ? 'Must be an integer' : null;
}

/** true, false, their words in any case (a spreadsheet writes `TRUE`), 1 and 0. */
const BOOLEANS = new Map([
  ['true', true],
  ['1', true],
  ['false', false],
  ['0', false],
]);
const readBoolean = (v: unknown) =>
  typeof v === 'object' ? undefined : BOOLEANS.get(String(v).trim().toLowerCase());

/** A stored file is an object, or a list of them; its text is nobody's file. */
const fileRefusal = (v: unknown) =>
  v === null || v === undefined || typeof v === 'object' ? null : 'Must be a file object';

/** A `date` is a day: read back as it is written, `2026-12-28`, not as midnight in some zone (ADR 0104). */
export const servedDay = (v: unknown) => {
  if (v instanceof Date) {
    return Number.isNaN(v.getTime()) ? null : v.toISOString().split('T')[0];
  }
  return typeof v === 'string' ? v.split('T')[0] : v;
};

export function registerCoreFieldTypes(registry: FieldTypeRegistry): void {
  registry.register({
    type: 'text',
    label: 'Text',
    category: 'text',
    db: { columnType: 'text' },
    api: {
      filterOperators: [
        'eq',
        'neq',
        'contains',
        'not_contains',
        'starts_with',
        'ends_with',
        'is_null',
        'is_not_null',
      ],
      validate: (v, f) => {
        if (f.required && (!v || (typeof v === 'string' && v.trim() === ''))) {
          return `${f.label || f.name} is required`;
        }
        return null;
      },
    },
    typescript: { inputType: 'string', outputType: 'string' },
  });

  registry.register({
    type: 'number',
    label: 'Number',
    category: 'number',
    db: { columnType: 'numeric' },
    api: {
      filterOperators: [
        'eq',
        'neq',
        'lt',
        'lte',
        'gt',
        'gte',
        'in',
        'not_in',
        'is_null',
        'is_not_null',
      ],
      deserialize: (v) => exactNumber(v, false),
      validate: (v) => numberRefusal(v),
    },
    typescript: { inputType: 'number | string', outputType: 'string' },
  });

  registry.register({
    type: 'boolean',
    label: 'Boolean',
    category: 'special',
    db: { columnType: 'boolean', defaultValue: 'false' },
    api: {
      filterOperators: ['eq'],
      // null stays null: a nullable boolean set to null was stored as false.
      deserialize: (v) => (v === null || v === undefined || v === '' ? null : readBoolean(v)),
      validate: (v) =>
        v === null || v === undefined || v === '' || readBoolean(v) !== undefined
          ? null
          : 'Must be true or false',
    },
    typescript: { inputType: 'boolean', outputType: 'boolean' },
  });

  registry.register({
    type: 'date',
    label: 'Date',
    category: 'date',
    db: { columnType: 'date' },
    api: {
      serialize: servedDay,
      filterOperators: ['eq', 'neq', 'lt', 'lte', 'gt', 'gte', 'is_null', 'is_not_null'],
    },
    typescript: { inputType: 'string', outputType: 'string' },
  });

  registry.register({
    type: 'datetime',
    label: 'DateTime',
    category: 'date',
    db: { columnType: 'timestamptz' },
    api: {
      filterOperators: ['eq', 'neq', 'lt', 'lte', 'gt', 'gte', 'is_null', 'is_not_null'],
    },
    typescript: { inputType: 'string', outputType: 'string' },
  });

  registry.register({
    type: 'email',
    label: 'Email',
    category: 'text',
    db: { columnType: 'text' },
    api: {
      filterOperators: ['eq', 'neq', 'contains', 'is_null', 'is_not_null'],
      validate: (v) => {
        if (v && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) return 'Invalid email address';
        return null;
      },
    },
    typescript: { inputType: 'string', outputType: 'string' },
  });

  registry.register({
    type: 'url',
    label: 'URL',
    category: 'text',
    db: { columnType: 'text' },
    api: {
      filterOperators: ['eq', 'neq', 'contains', 'is_null', 'is_not_null'],
      validate: (v) => (!v || isLinkUrl(v) ? null : 'Invalid URL'),
    },
    typescript: { inputType: 'string', outputType: 'string' },
  });

  registry.register({
    type: 'uuid',
    label: 'UUID',
    category: 'special',
    // No default: primary `id` is added as a hardcoded column in DDLManager.
    // Setting gen_random_uuid() here would leak into FK columns (organization_id, contact_id, …)
    // and replace a legitimate NULL FK with a random UUID on INSERT, breaking referential integrity.
    db: { columnType: 'uuid' },
    api: {
      filterOperators: ['eq', 'neq', 'in', 'not_in', 'is_null', 'is_not_null'],
    },
    typescript: { inputType: 'string', outputType: 'string' },
  });

  registry.register({
    type: 'json',
    label: 'JSON',
    category: 'special',
    db: { columnType: 'jsonb' },
    api: {
      // No `deserialize`. It used to be
      // `(v) => (typeof v === 'object' ? JSON.stringify(v) : v)`, which handed
      // the write path a JSON STRING for a `jsonb` column -- and a string
      // parameter is stored as a jsonb string containing JSON text, not as the
      // value. Measured on a real collection: `jsonb_typeof` said `string`,
      // `payload->>'a'` was NULL and `payload ? 'a'` was false, for an object
      // and for an array alike. Every jsonb operator, index and filter over a
      // `json` field was therefore inert.
      //
      // Nothing complained because a `serialize` parsed the string back on the
      // way out, so the API round-trip looked correct while the column held
      // something no query could reach. It is gone too: a string in a `json`
      // field is a JSON string, and parsing it failed the write's own answer. `lib/jsonb.ts` records the same four
      // forms measured against this driver.
      //
      // `file` and `image` -- the other two jsonb types -- never had one, which
      // is why they were unaffected. The binding itself is `dynamic.ts`'s job
      // now, for every caller rather than only the ones that come through here.
      filterOperators: ['is_null', 'is_not_null'],
    },
    // Any JSON value: a list, a text and a number are stored too.
    typescript: { inputType: 'any', outputType: 'any' },
  });

  registry.register({
    type: 'richtext',
    label: 'Rich Text',
    category: 'text',
    db: { columnType: 'text' },
    api: {
      filterOperators: ['contains', 'is_null', 'is_not_null'],
    },
    typescript: { inputType: 'string', outputType: 'string' },
  });

  registry.register({
    type: 'file',
    label: 'File',
    category: 'media',
    db: { columnType: 'jsonb' },
    api: {
      filterOperators: ['is_null', 'is_not_null'],
      validate: fileRefusal,
    },
    // A stored file by id (ADR 0032/0033), never an address: a private file is
    // reached through a signed URL as the reader. `options.multiple` holds a list.
    typescript: {
      inputType: '{ id: string; name: string; size?: number; type?: string }',
      outputType: '{ id: string; name: string; size?: number; type?: string }',
    },
  });

  registry.register({
    type: 'enum',
    label: 'Enum / Select',
    category: 'special',
    db: { columnType: 'text' },
    api: {
      filterOperators: ['eq', 'neq', 'in', 'not_in', 'is_null', 'is_not_null'],
      validate: (v, f) => {
        const allowed: string[] = f.options?.values || [];
        if (v && allowed.length > 0 && !allowed.includes(v)) {
          return `Invalid value. Allowed: ${allowed.join(', ')}`;
        }
        return null;
      },
    },
    typescript: { inputType: 'string', outputType: 'string' },
  });

  registry.register({
    type: 'reference',
    label: 'Reference (Many to One)',
    category: 'relation',
    db: { columnType: 'uuid' },
    api: {
      filterOperators: ['eq', 'neq', 'in', 'not_in', 'is_null', 'is_not_null'],
    },
    typescript: { inputType: 'string', outputType: 'string' },
  });

  registry.register({
    type: 'm2o',
    label: 'Many to One',
    category: 'relation',
    db: { columnType: 'uuid' },
    api: {
      filterOperators: ['eq', 'neq', 'in', 'not_in', 'is_null', 'is_not_null'],
    },
    typescript: { inputType: 'string', outputType: 'string' },
  });

  registry.register({
    type: 'location',
    label: 'Location (Point)',
    category: 'location',
    // A built-in `point` (x = longitude, y = latitude, WGS 84), GiST-indexed:
    // radius and box questions need no PostGIS (ADR 0019 tier 1).
    db: { columnType: 'point', indexType: 'gist' },
    api: {
      // A point is read as its text form, `(lng,lat)`.
      serialize: (v) => {
        const m = typeof v === 'string' ? /^\(([^,]+),([^)]+)\)$/.exec(v) : null;
        return m ? { lat: Number(m[2]), lng: Number(m[1]) } : v;
      },
      deserialize: (v) => {
        if (v === null || v === undefined) return v;
        const { lat, lng } = v as { lat: number; lng: number };
        return `(${lng},${lat})`;
      },
      validate: (v, f) => {
        if (v === null || v === undefined) {
          return f.required ? `${f.label || f.name} is required` : null;
        }
        const { lat, lng } = (typeof v === 'object' ? v : {}) as Record<string, unknown>;
        const ok =
          typeof lat === 'number' &&
          typeof lng === 'number' &&
          lat >= -90 &&
          lat <= 90 &&
          lng >= -180 &&
          lng <= 180;
        return ok ? null : `${f.label || f.name} must be { lat: -90..90, lng: -180..180 }`;
      },
      filterOperators: ['near', 'within', 'is_null', 'is_not_null'],
    },
    typescript: {
      inputType: '{ lat: number; lng: number }',
      outputType: '{ lat: number; lng: number }',
    },
  });

  registry.register({
    type: 'computed',
    label: 'Computed Field',
    description: "A value worked out from the record's other fields by a formula",
    category: 'special',
    // A generated column (ADR 0089). Everything that reads the field sees its
    // result type instead (`normalizeFields`).
    db: { columnType: 'numeric', columnTypeOf: (f) => COMPUTED_RESULTS[computedResult(f)] },
    api: { filterOperators: ['is_null', 'is_not_null'] },
    typescript: { inputType: 'never', outputType: 'any' },
  });

  // ── Number types ─────────────────────────────────────────────

  registry.register({
    type: 'integer',
    label: 'Integer',
    category: 'number',
    db: { columnType: 'bigint' },
    api: {
      filterOperators: [
        'eq',
        'neq',
        'lt',
        'lte',
        'gt',
        'gte',
        'in',
        'not_in',
        'is_null',
        'is_not_null',
      ],
      deserialize: (v) => exactNumber(v, true),
      validate: (v) => numberRefusal(v, true),
    },
    typescript: { inputType: 'number | string', outputType: 'string' },
  });

  registry.register({
    type: 'float',
    label: 'Float',
    category: 'number',
    db: { columnType: 'double precision' },
    api: {
      filterOperators: ['eq', 'neq', 'lt', 'lte', 'gt', 'gte', 'is_null', 'is_not_null'],
      deserialize: (v) => (v === '' || v === null || v === undefined ? null : Number(v)),
      validate: (v) => numberRefusal(v),
    },
    typescript: { inputType: 'number', outputType: 'number' },
  });

  // ── Text variants ─────────────────────────────────────────────

  registry.register({
    type: 'textarea',
    label: 'Textarea',
    category: 'text',
    db: { columnType: 'text' },
    api: {
      filterOperators: ['contains', 'not_contains', 'is_null', 'is_not_null'],
    },
    typescript: { inputType: 'string', outputType: 'string' },
  });

  registry.register({
    type: 'password',
    label: 'Password',
    description: 'Stored as an argon2id hash. Never returned in API responses.',
    category: 'text',
    db: { columnType: 'text' },
    api: {
      filterOperators: [],
      serialize: () => undefined, // never expose password hash
      deserialize: async (v: string) => {
        if (!v || isPasswordHash(v)) return v; // already hashed
        try {
          // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
          return (await (globalThis as any).Bun?.password?.hash(v)) ?? v;
        } catch {
          return v;
        }
      },
      validate: (v, f) => {
        if (f.required && !v) return `${f.label || f.name} is required`;
        if (v && typeof v === 'string' && !isPasswordHash(v) && v.length < 8) {
          return 'Password must be at least 8 characters';
        }
        return null;
      },
    },
    typescript: { inputType: 'string', outputType: 'undefined' },
  });

  // ADR 0024: served to no one as `password` is (outputType 'undefined' makes it
  // unserved, sealed, unfilterable and out of revisions), but reversible: only
  // its owning extension reads the plaintext, through `host.collections`.
  registry.register({
    type: 'secret',
    label: 'Secret',
    description:
      'Write-only. Encrypted at rest; only the extension that owns the collection reads it.',
    category: 'text',
    db: { columnType: 'text' },
    api: {
      filterOperators: [],
      serialize: () => undefined,
      // Plaintext here; the write pipeline seals it to its row (`processInput`,
      // ADR 0059), always, with no plaintext mode, and a value that already
      // reads as ciphertext is sealed again: ciphertext copied from elsewhere
      // must not be planted as this secret. No key: `encryptField` refuses.
      deserialize: (v: unknown) => (v === null || v === undefined ? null : String(v)),
      validate: (v, f) => {
        if (f.required && (v === undefined || v === null || v === '')) {
          return `${f.label || f.name} is required`;
        }
        if (v !== undefined && v !== null && typeof v !== 'string') {
          return `${f.label || f.name} must be a string`;
        }
        return null;
      },
    },
    typescript: { inputType: 'string', outputType: 'undefined' },
  });

  registry.register({
    type: 'slug',
    label: 'Slug',
    description: 'URL-safe identifier, auto-generated from a source field',
    category: 'text',
    db: { columnType: 'text', indexType: 'btree' },
    api: {
      filterOperators: ['eq', 'neq', 'contains', 'starts_with', 'is_null', 'is_not_null'],
      deserialize: (v: unknown) => {
        if (v === null || v === undefined || v === '') return v;
        return String(v)
          .toLowerCase()
          .normalize('NFD')
          .replace(/[\u0300-\u036f]/g, '')
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '');
      },
      validate: (v) =>
        v === null || v === undefined || typeof v === 'string' || typeof v === 'number'
          ? null
          : 'Must be text',
    },
    typescript: { inputType: 'string', outputType: 'string' },
  });

  registry.register({
    type: 'color',
    label: 'Color',
    description: 'Hex color value (e.g. #FF5733)',
    category: 'special',
    db: { columnType: 'text' },
    api: {
      filterOperators: ['eq', 'neq', 'is_null', 'is_not_null'],
      validate: (v) => {
        if (v && !/^#([0-9A-Fa-f]{3}|[0-9A-Fa-f]{6}|[0-9A-Fa-f]{8})$/.test(v)) {
          return 'Must be a valid hex color (e.g. #FF5733)';
        }
        return null;
      },
    },
    typescript: { inputType: 'string', outputType: 'string' },
  });

  registry.register({
    type: 'phone',
    label: 'Phone',
    category: 'text',
    db: { columnType: 'text' },
    api: {
      filterOperators: ['eq', 'neq', 'contains', 'is_null', 'is_not_null'],
      validate: (v) => {
        if (v && !/^\+?[\d\s\-().]{7,20}$/.test(v)) return 'Invalid phone number';
        return null;
      },
    },
    typescript: { inputType: 'string', outputType: 'string' },
  });

  registry.register({
    type: 'tags',
    label: 'Tags',
    description: 'Array of text tags',
    category: 'special',
    // getColumnDDL wraps string defaults in quotes, so {} (not '{}') yields DEFAULT '{}'.
    // The previous "'{}'" produced DEFAULT ''{}'' — a syntax error that silently aborted
    // every CREATE TABLE whose schema used `tags`, including contacts and organizations.
    db: { columnType: 'text[]', defaultValue: '{}' },
    api: {
      filterOperators: ['contains', 'is_null', 'is_not_null'],
      serialize: (v) => (Array.isArray(v) ? v : []),
      deserialize: (v) =>
        Array.isArray(v)
          ? v
          : typeof v === 'string' && v !== ''
            ? v.split(',').map((s: string) => s.trim())
            : [],
      validate: (v) =>
        v === null ||
        v === undefined ||
        typeof v === 'string' ||
        (Array.isArray(v) && v.every((t) => typeof t === 'string' || typeof t === 'number'))
          ? null
          : 'Must be a list of texts',
    },
    typescript: { inputType: 'string[]', outputType: 'string[]' },
  });

  // ── Media ─────────────────────────────────────────────────────

  registry.register({
    type: 'image',
    label: 'Image',
    description: 'Image file reference with metadata',
    category: 'media',
    db: { columnType: 'jsonb' },
    api: {
      filterOperators: ['is_null', 'is_not_null'],
      validate: fileRefusal,
    },
    typescript: {
      inputType:
        '{ url: string; name: string; size: number; width?: number; height?: number; alt?: string }',
      outputType:
        '{ url: string; name: string; size: number; width?: number; height?: number; alt?: string }',
    },
  });

  // ── Relation types (virtual — no DB column) ───────────────────

  registry.register({
    type: 'o2m',
    label: 'One to Many',
    description:
      'Reverse side of an m2o relation. No DB column — resolved via relation definition.',
    category: 'relation',
    db: { columnType: 'text', virtual: true },
    api: { filterOperators: [] },
    typescript: { inputType: 'string[]', outputType: 'any[]' },
  });

  registry.register({
    type: 'm2m',
    label: 'Many to Many',
    description: 'Junction table relation. No DB column on source table.',
    category: 'relation',
    db: { columnType: 'text', virtual: true },
    api: { filterOperators: ['eq', 'in', 'is_null', 'is_not_null'] },
    typescript: {
      inputType: 'string[] | { add?: string[]; remove?: string[] } | null',
      outputType: 'string[]',
    },
  });

  registry.register({
    type: 'm2a',
    label: 'Many to Any',
    description: 'Links to records of several collections, such as an invoice or a client.',
    category: 'relation',
    // The links themselves, `[{collection, id}]` (ADR 0090); written and
    // filtered by `lib/data/m2a.ts`.
    db: { columnType: 'jsonb', indexType: 'gin' },
    api: { filterOperators: ['contains', 'is_null', 'is_not_null'] },
    typescript: {
      inputType: '{ collection: string; id: string }[]',
      outputType: '{ collection: string; id: string }[]',
    },
  });

  // ── Geospatial (requires PostGIS) ─────────────────────────────

  registry.register({
    type: 'geometry',
    label: 'Geometry',
    description: 'Arbitrary geometry (requires PostGIS). Stored as GEOMETRY type.',
    category: 'location',
    db: {
      columnType: 'GEOMETRY',
      indexType: 'gist',
      requiresExtensions: ['postgis'],
    },
    api: {
      // Polygon `within`/`intersects` are ADR 0019 tier 2 (PostGIS), not built.
      filterOperators: ['is_null', 'is_not_null'],
      serialize: geometryToGeoJson,
      validate: (v) =>
        v === null || v === undefined || typeof v === 'string' || typeof v === 'object'
          ? null
          : 'Must be a GeoJSON geometry or its text form',
    },
    typescript: {
      inputType: '{ type: string; coordinates: any }',
      outputType: '{ type: string; coordinates: any }',
    },
  });

  // ── AI / Vector (requires pgvector) ──────────────────────────

  registry.register({
    type: 'vector',
    label: 'Vector Embedding',
    description: 'Fixed-dimension float vector for semantic search (requires pgvector).',
    category: 'special',
    db: {
      columnType: `vector(${DEFAULT_DIMENSIONS})`,
      columnTypeOf: (field) => `vector(${vectorDimensions(field)})`,
      requiresExtensions: ['vector'],
    },
    api: {
      filterOperators: ['is_null', 'is_not_null'],
      serialize: (v) => (Array.isArray(v) ? v : typeof v === 'string' ? JSON.parse(v) : v),
      deserialize: (v) => (Array.isArray(v) ? `[${v.join(',')}]` : v),
      validate: (v, f) => {
        if (v === null || v === undefined) {
          return f.required ? `${f.label || f.name} is required` : null;
        }
        return vectorRefusal(v, vectorDimensions(f));
      },
    },
    typescript: { inputType: 'number[]', outputType: 'number[]' },
  });

  // ── Additional Number types ───────────────────────────────────

  registry.register({
    type: 'smallint',
    label: 'Small Integer',
    description: '2-byte integer (-32768 to 32767). Useful for small counters, status codes.',
    category: 'number',
    db: { columnType: 'smallint' },
    api: {
      filterOperators: [
        'eq',
        'neq',
        'lt',
        'lte',
        'gt',
        'gte',
        'in',
        'not_in',
        'is_null',
        'is_not_null',
      ],
      deserialize: (v) =>
        v === '' || v === null || v === undefined ? null : Math.trunc(Number(v)),
      validate: (v) => numberRefusal(v, true),
    },
    typescript: { inputType: 'number', outputType: 'number' },
  });

  registry.register({
    type: 'real',
    label: 'Real (float4)',
    description: 'Single-precision floating-point number (4 bytes). Less precise than double.',
    category: 'number',
    db: { columnType: 'real' },
    api: {
      filterOperators: ['eq', 'neq', 'lt', 'lte', 'gt', 'gte', 'is_null', 'is_not_null'],
      deserialize: (v) => (v === '' || v === null || v === undefined ? null : Number(v)),
      validate: (v) => numberRefusal(v),
    },
    typescript: { inputType: 'number', outputType: 'number' },
  });

  registry.register({
    type: 'decimal',
    label: 'Decimal',
    description: 'Exact numeric of any precision. Use for financial data.',
    category: 'number',
    db: { columnType: 'numeric' },
    api: {
      filterOperators: ['eq', 'neq', 'lt', 'lte', 'gt', 'gte', 'is_null', 'is_not_null'],
      deserialize: (v) => exactNumber(v, false),
      validate: (v) => numberRefusal(v),
    },
    typescript: { inputType: 'number | string', outputType: 'string' },
  });

  registry.register({
    type: 'money',
    label: 'Money',
    description: 'Exact amount, without a currency. Keep the currency in a field of its own.',
    category: 'number',
    // Not Postgres `money`: that one is read and printed in the server's locale.
    db: { columnType: 'numeric' },
    api: {
      filterOperators: ['eq', 'neq', 'lt', 'lte', 'gt', 'gte', 'is_null', 'is_not_null'],
      deserialize: (v) => exactNumber(v, false),
      validate: (v) => numberRefusal(v),
    },
    typescript: { inputType: 'number | string', outputType: 'string' },
  });

  // ── Additional Text types ─────────────────────────────────────

  registry.register({
    type: 'varchar',
    label: 'Varchar',
    description: 'Variable-length string with no length limit (`character varying`).',
    category: 'text',
    db: { columnType: 'character varying' },
    api: {
      filterOperators: [
        'eq',
        'neq',
        'contains',
        'not_contains',
        'starts_with',
        'ends_with',
        'is_null',
        'is_not_null',
      ],
    },
    typescript: { inputType: 'string', outputType: 'string' },
  });

  registry.register({
    type: 'char',
    label: 'Char (1)',
    description:
      'Exactly one character (`character`, which is `char(1)`); a longer value answers 422.',
    category: 'text',
    db: { columnType: 'character' },
    api: {
      filterOperators: ['eq', 'neq', 'contains', 'is_null', 'is_not_null'],
    },
    typescript: { inputType: 'string', outputType: 'string' },
  });

  // ── Additional Date & Time types ──────────────────────────────

  registry.register({
    type: 'time',
    label: 'Time',
    description: 'Time of day without date or timezone.',
    category: 'date',
    db: { columnType: 'time' },
    api: {
      filterOperators: ['eq', 'neq', 'lt', 'lte', 'gt', 'gte', 'is_null', 'is_not_null'],
    },
    typescript: { inputType: 'string', outputType: 'string' },
  });

  registry.register({
    type: 'timetz',
    label: 'Time with Timezone',
    description: 'Time of day including timezone offset.',
    category: 'date',
    db: { columnType: 'timetz' },
    api: {
      filterOperators: ['eq', 'neq', 'lt', 'lte', 'gt', 'gte', 'is_null', 'is_not_null'],
    },
    typescript: { inputType: 'string', outputType: 'string' },
  });

  registry.register({
    type: 'interval',
    label: 'Interval',
    description:
      "Time interval / duration (e.g. '1 year 2 months', '3 hours'). Useful for subscriptions, scheduling.",
    category: 'date',
    db: { columnType: 'interval' },
    api: {
      filterOperators: ['eq', 'neq', 'lt', 'lte', 'gt', 'gte', 'is_null', 'is_not_null'],
    },
    typescript: { inputType: 'string', outputType: 'string' },
  });

  // ── Advanced / PostgreSQL Native ──────────────────────────────

  registry.register({
    type: 'bytea',
    label: 'Binary (bytea)',
    description: 'Binary data stored directly in the database. Useful for thumbnails, PDFs.',
    category: 'advanced',
    db: { columnType: 'bytea' },
    // Base64 both ways. The driver bound a string as its own bytes (a base64
    // value came back as its ASCII) and a read answered the Buffer's JSON
    // shape, `{"type":"Buffer","data":[...]}`, so nothing round-tripped.
    api: {
      filterOperators: ['is_null', 'is_not_null'],
      // A number, boolean, object or list is not bytes: refused here, not
      // bound by the driver (500, or an object's JSON text stored as bytes).
      validate: (v) =>
        v !== null &&
        v !== undefined &&
        (typeof v !== 'string' || v.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(v))
          ? 'Must be base64'
          : null,
      deserialize: (v) => (typeof v === 'string' ? Buffer.from(v, 'base64') : v),
      serialize: (v) => (v instanceof Uint8Array ? Buffer.from(v).toString('base64') : v),
    },
    typescript: { inputType: 'string', outputType: 'string' },
  });

  registry.register({
    type: 'tsvector',
    label: 'Full-Text Vector',
    description:
      'PostgreSQL tsvector for native full-text search indexing (GIN index auto-created).',
    category: 'advanced',
    db: { columnType: 'tsvector', indexType: 'gin' },
    api: {
      filterOperators: ['is_null', 'is_not_null'],
    },
    typescript: { inputType: 'string', outputType: 'string' },
  });

  registry.register({
    type: 'inet',
    label: 'IP Address',
    description: 'IPv4 or IPv6 host address with optional subnet.',
    category: 'advanced',
    db: { columnType: 'inet' },
    api: {
      filterOperators: ['eq', 'neq', 'contains', 'is_null', 'is_not_null'],
    },
    typescript: { inputType: 'string', outputType: 'string' },
  });

  registry.register({
    type: 'cidr',
    label: 'Network Address',
    description: 'IPv4 or IPv6 network in CIDR notation (e.g. 192.168.100.0/24).',
    category: 'advanced',
    db: { columnType: 'cidr' },
    api: {
      filterOperators: ['eq', 'neq', 'is_null', 'is_not_null'],
    },
    typescript: { inputType: 'string', outputType: 'string' },
  });

  registry.register({
    type: 'macaddr',
    label: 'MAC Address',
    description:
      'Hardware MAC address (e.g. 08:00:2b:01:02:03). Useful for IoT and network inventory.',
    category: 'advanced',
    db: { columnType: 'macaddr' },
    api: {
      filterOperators: ['eq', 'neq', 'is_null', 'is_not_null'],
    },
    typescript: { inputType: 'string', outputType: 'string' },
  });

  registry.register({
    type: 'xml',
    label: 'XML',
    description: 'XML document or fragment with syntax validation.',
    category: 'advanced',
    db: { columnType: 'xml' },
    api: {
      filterOperators: ['is_null', 'is_not_null'],
    },
    typescript: { inputType: 'string', outputType: 'string' },
  });

  registry.register({
    type: 'bit',
    label: 'Bit String',
    description: 'A single bit (`bit`, which is `bit(1)`); use varbit for longer strings.',
    category: 'advanced',
    db: { columnType: 'bit' },
    api: {
      filterOperators: ['eq', 'neq', 'is_null', 'is_not_null'],
    },
    typescript: { inputType: 'string', outputType: 'string' },
  });

  registry.register({
    type: 'varbit',
    label: 'Bit Varying',
    description: 'Variable-length bit string. Like varchar but for bits.',
    category: 'advanced',
    db: { columnType: 'varbit' },
    api: {
      filterOperators: ['eq', 'neq', 'is_null', 'is_not_null'],
    },
    typescript: { inputType: 'string', outputType: 'string' },
  });

  // ── Range types ───────────────────────────────────────────────
  //
  // Typed as the range literal ('[1,5)'), which is what the driver returns and
  // what the column accepts. `{ lower, upper }` was never true: reads came back
  // as the literal, and an object write failed with "malformed range literal".

  registry.register({
    type: 'int4range',
    label: 'Integer Range',
    description: 'Range of 4-byte integers. Useful for versioning, pagination ranges.',
    category: 'advanced',
    db: { columnType: 'int4range' },
    api: {
      filterOperators: ['contains', 'is_null', 'is_not_null'],
    },
    typescript: {
      inputType: 'string',
      outputType: 'string',
    },
  });

  registry.register({
    type: 'int8range',
    label: 'Big Integer Range',
    description: 'Range of 8-byte integers.',
    category: 'advanced',
    db: { columnType: 'int8range' },
    api: {
      filterOperators: ['contains', 'is_null', 'is_not_null'],
    },
    typescript: {
      inputType: 'string',
      outputType: 'string',
    },
  });

  registry.register({
    type: 'numrange',
    label: 'Numeric Range',
    description: 'Range of arbitrary-precision numbers. Useful for price brackets.',
    category: 'advanced',
    db: { columnType: 'numrange' },
    api: {
      filterOperators: ['contains', 'is_null', 'is_not_null'],
    },
    typescript: {
      inputType: 'string',
      outputType: 'string',
    },
  });

  registry.register({
    type: 'daterange',
    label: 'Date Range',
    description: 'Range of calendar dates. Useful for booking, event periods.',
    category: 'advanced',
    db: { columnType: 'daterange' },
    api: {
      filterOperators: ['contains', 'is_null', 'is_not_null'],
    },
    typescript: {
      inputType: 'string',
      outputType: 'string',
    },
  });

  registry.register({
    type: 'tsrange',
    label: 'Timestamp Range',
    description: 'Range of timestamps without timezone. Useful for scheduling, availability.',
    category: 'advanced',
    db: { columnType: 'tsrange' },
    api: {
      filterOperators: ['contains', 'is_null', 'is_not_null'],
    },
    typescript: {
      inputType: 'string',
      outputType: 'string',
    },
  });

  registry.register({
    type: 'tstzrange',
    label: 'Timestamp+TZ Range',
    description: 'Range of timestamps with timezone. Preferred for scheduling across timezones.',
    category: 'advanced',
    db: { columnType: 'tstzrange' },
    api: {
      filterOperators: ['contains', 'is_null', 'is_not_null'],
    },
    typescript: {
      inputType: 'string',
      outputType: 'string',
    },
  });
}
