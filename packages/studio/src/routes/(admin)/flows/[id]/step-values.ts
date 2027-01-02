/** One value a writing step can set: a field of the collection, or an input of the action. */
export interface ValueField {
  name: string;
  label: string;
  type: string;
  required?: boolean;
}

const NUMBERS = new Set(['number', 'integer', 'money']);
const STRUCTURES = new Set(['json', 'tags', 'object', 'array']);

/** The text shown for a stored value. */
export const valueText = (value: unknown): string =>
  value === undefined || value === null
    ? ''
    : typeof value === 'string'
      ? value
      : JSON.stringify(value);

/**
 * What the step stores for a typed text: a number, a yes/no or a JSON value where
 * the field takes one and the text is exactly that, else the text. `1.0` stays a
 * text, or the box would rewrite it to `1` before `1.05` could be typed.
 */
export function typedValue(text: string, type: string): unknown {
  if (NUMBERS.has(type)) {
    const n = Number(text);
    return text !== '' && String(n) === text && Number.isFinite(n) ? n : text;
  }
  if (type === 'boolean' && (text === 'true' || text === 'false')) return text === 'true';
  if (STRUCTURES.has(type) && /^\s*[[{]/.test(text)) {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  return text;
}

/** An action's input schema (`GET /api/actions`) as the values it takes. */
export function inputFields(schema: unknown): ValueField[] {
  const s = (schema ?? {}) as {
    properties?: Record<string, { type?: unknown; title?: unknown }>;
    required?: unknown;
  };
  const required = Array.isArray(s.required) ? s.required : [];
  return Object.entries(s.properties ?? {}).map(([name, p]) => ({
    name,
    label: typeof p?.title === 'string' ? p.title : name,
    type: typeof p?.type === 'string' ? p.type : 'string',
    required: required.includes(name),
  }));
}
