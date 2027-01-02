/**
 * `@zveltio/sdk/studio`: the shape of a form drawn from data, which the kit's
 * `SchemaForm` and its callers share. An extension adds nothing here: what it
 * shows is a view (`@zveltio/sdk/view`, ADR 0109).
 */
/** A form as `SchemaForm` draws it. */
export interface FormSchema {
  /** Stable form id. */
  id: string;
  /** Fields in render order. */
  fields: FormField[];
  /** Free-form metadata renderers may inspect. */
  meta?: Record<string, unknown>;
}

/** One field of it. */
export interface FormField {
  name: string;
  type: string;
  label?: string;
  required?: boolean;
  hidden?: boolean;
  options?: Array<string | { value: string; label: string }>;
  validators?: Array<(value: unknown) => string | null>;
  /** Anything else the renderer needs. */
  [k: string]: unknown;
}
