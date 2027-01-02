/**
 * `{{trigger.record.email}}` in a step's text: a dotted path over the two names
 * a condition reads, `trigger` (what started the run) and `output` (what the
 * step before returned). Own properties and array indexes only; no expression,
 * so nothing here evaluates author text.
 *
 * A path with no value fails the step. Sent blank or as written, the message
 * would reach a customer as "Hello {{trigger.record.nmae}}" on a successful run.
 * A field that is there and null is an empty text.
 */

const TOKEN = /\{\{\s*(.*?)\s*\}\}/g;
const PATH = /^(?:trigger|output)(?:\.[\w-]+)*$/;

export interface TokenScope {
  trigger: unknown;
  output: unknown;
}

type Encode = (text: string) => string;

const asIs: Encode = (text) => text;

const HTML: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/** For a value put into the HTML of a mail: a record's text is not markup. */
export const forHtml: Encode = (text) => text.replace(/[&<>"']/g, (c) => HTML[c]!);

/** What a step's config may carry tokens in, by step type. Nowhere else is one read. */
const TOKEN_FIELDS: Record<string, readonly string[]> = {
  run_script: ['input'],
  send_email: ['to', 'from', 'cc', 'bcc', 'subject', 'body', 'body_html'],
  webhook: ['url', 'headers', 'body'],
  send_notification: ['user_id', 'title', 'message', 'action_url'],
  create_record: ['data'],
  update_record: ['id', 'data'],
  delete_record: ['id'],
  run_action: ['input'],
  export_collection: ['filename', 'email_to', 'email_subject', 'email_body'],
};

/** Why a step's tokens cannot be read, asked when the step is saved. */
export function tokenErrors(type: string, config: Record<string, unknown>): string[] {
  const errors: string[] = [];
  const visit = (value: unknown, field: string): void => {
    if (typeof value === 'string') {
      for (const [token, path] of value.matchAll(TOKEN)) {
        if (!PATH.test(path!)) {
          errors.push(`${field}: ${token} is not a path that starts with trigger or output`);
        }
      }
    } else if (value && typeof value === 'object') {
      for (const inner of Object.values(value)) visit(inner, field);
    }
  };
  for (const field of TOKEN_FIELDS[type] ?? []) visit(config[field], field);
  return errors;
}

/** `value` with every text in it, however deep, put through `next`. */
function mapTexts(value: unknown, next: (text: string) => string): unknown {
  if (typeof value === 'string') return next(value);
  if (Array.isArray(value)) return value.map((v) => mapTexts(v, next));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapTexts(v, next)]));
  }
  return value;
}

// In a condition: a quoted text, left alone, or a member of the record, as
// `trigger.record.name` or `trigger.record["name"]`.
const TEXT_OR_MEMBER =
  /[rRbB]{0,2}(?:"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(?<![\w.])(trigger\s*\.\s*record\s*)(?:\.\s*(\w+)|\[\s*(["'])(\w+)\3\s*\])/g;

/**
 * A step's config after the field `from` became `to`. `ofTrigger`: the renamed
 * field is of the collection that starts the flow, so the step reads it in
 * `trigger.record`. `ofStep`: it is of the collection the step exports or writes.
 * What a script does with its input is the author's code, and stays.
 */
export function renameInStep(
  type: string,
  config: Record<string, unknown>,
  from: string,
  to: string,
  is: { ofTrigger: boolean; ofStep: boolean },
): Record<string, unknown> {
  const next = { ...config };
  if (is.ofTrigger && type === 'condition' && typeof next.expression === 'string') {
    next.expression = next.expression.replace(
      TEXT_OR_MEMBER,
      (all, record?: string, member?: string, quote?: string, key?: string) => {
        if (!record || (member ?? key) !== from) return all;
        return member ? `${record}.${to}` : `${record}[${quote}${to}${quote}]`;
      },
    );
  }
  if (is.ofTrigger) {
    for (const field of TOKEN_FIELDS[type] ?? []) {
      if (!(field in next)) continue;
      next[field] = mapTexts(next[field], (text) =>
        text.replace(TOKEN, (token, path: string) => {
          const keys = path.split('.');
          if (keys[0] !== 'trigger' || keys[1] !== 'record' || keys[2] !== from) return token;
          return token.replace(path, ['trigger', 'record', to, ...keys.slice(3)].join('.'));
        }),
      );
    }
  }
  if (is.ofStep && Array.isArray(next.columns)) {
    next.columns = next.columns.map((c) => (c === from ? to : c));
  }
  const { data } = next;
  if (is.ofStep && data && typeof data === 'object' && !Array.isArray(data)) {
    next.data = Object.fromEntries(
      Object.entries(data).map(([field, value]) => [field === from ? to : field, value]),
    );
  }
  return next;
}

function read(path: string, scope: TokenScope): unknown {
  let value: unknown = PATH.test(path) ? scope : undefined;
  for (const key of path.split('.')) {
    value =
      value !== null && typeof value === 'object' && Object.hasOwn(value, key)
        ? (value as Record<string, unknown>)[key]
        : undefined;
  }
  if (value === undefined) throw new Error(`{{${path}}} has no value in this run`);
  return value;
}

function asText(value: unknown): string {
  if (value === null) return '';
  if (value instanceof Date) return value.toISOString();
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

/** `text` with each token replaced by its value, encoded for where it lands. */
export function fillText(text: string, scope: TokenScope, encode: Encode = asIs): string {
  return text.replace(TOKEN, (_, path: string) => encode(asText(read(path, scope))));
}

const dotSegments = (url: string) =>
  url
    .trim()
    .split(/[?#]/)[0]!
    .split('/')
    .filter((s) => s === '.' || s === '..').length;

/**
 * A URL: a value inside one is percent-encoded, so a record's text cannot add a
 * query parameter or a path segment. A URL that is one token is the value.
 */
export function fillUrl(url: string, scope: TokenScope): string {
  const whole = /^\{\{[^{}]*\}\}$/.test(url.trim());
  const filled = fillText(url.trim(), scope, whole ? asIs : encodeURIComponent);
  // `.` and `..` survive the encoding, and the URL parser climbs them: `/items/{{id}}/view` would become `/view`.
  if (!whole && dotSegments(filled) > dotSegments(url)) {
    throw new Error(
      'A value placed in the URL path is "." or "..", which would change the address',
    );
  }
  return filled;
}

/**
 * JSON: every text in it is filled, and one that is a single token becomes the
 * value itself, so `{ "total": "{{trigger.record.total}}" }` sends a number.
 */
export function fillJson(value: unknown, scope: TokenScope): unknown {
  if (typeof value === 'string') {
    const single = /^\{\{\s*([^{}]*?)\s*\}\}$/.exec(value);
    return single ? read(single[1]!, scope) : fillText(value, scope);
  }
  if (Array.isArray(value)) return value.map((v) => fillJson(v, scope));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fillJson(v, scope)]));
  }
  return value;
}
