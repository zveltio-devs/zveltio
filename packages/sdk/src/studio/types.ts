/** What Studio itself registers: slots, form alters, routes. No extension code runs in a browser (ADR 0042). */

export interface StudioExtensionAPI {
  registerRoute(route: StudioRoute): void;
  registerFieldType(ft: StudioFieldType): void;
  registerAssetPreview(handler: AssetPreviewHandler): void;
  /**
   * Register a component into a named slot in core Studio (S3-03).
   * Slot names are stable strings declared by core (e.g. `dashboard.widgets`,
   * `collections.list.toolbar`). See the developer guide for the full list.
   */
  registerSlot(name: string, contribution: SlotContribution): void;
  /**
   * Drupal-style `hook_form_alter` for Studio forms (S3-02). The hook
   * receives a `form` object with `addField`, `hideField`, `reorder`,
   * `addValidator`. Form IDs are stable strings (e.g. `core:user-edit`,
   * `collection:zvd_contacts:edit`).
   */
  registerFormAlter(formId: string, hook: FormAlterHook): void;
  engineUrl: string;
}

/** S3-03: a single slot contribution. */
export interface SlotContribution {
  /** Svelte component to render. */
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  component: any;
  /**
   * Lower runs first. Default 100. Two contributions with the same
   * priority render in registration order.
   */
  priority?: number;
  /**
   * Optional predicate. If returns false, the contribution is skipped.
   * `ctx` carries whatever the slot host passes (typically `{ user }`).
   */
  visible?: (ctx: Record<string, unknown>) => boolean;
  /** Optional props passed to the component. */
  props?: Record<string, unknown>;
}

/** S3-02: signature of a form-alter hook. */
export type FormAlterHook = (form: FormAlterAPI, ctx: Record<string, unknown>) => void;

/** S3-02: the surface form-alter hooks operate on. */
export interface FormAlterAPI {
  addField(spec: { after?: string; before?: string; field: FormField }): void;
  hideField(name: string): void;
  reorder(order: string[]): void;
  addValidator(fieldName: string, validator: (value: unknown) => string | null): void;
  readonly fields: ReadonlyArray<FormField>;
}

/** S3-02: minimal form schema shape consumed by alters + renderers. */
export interface FormSchema {
  /** Stable form id; matched by `registerFormAlter`. */
  id: string;
  /** Fields in render order. */
  fields: FormField[];
  /** Free-form metadata renderers may inspect. */
  meta?: Record<string, unknown>;
}

/** S3-02: a single form field as seen by alters. */
export interface FormField {
  name: string;
  type: string;
  label?: string;
  required?: boolean;
  hidden?: boolean;
  options?: Array<string | { value: string; label: string }>;
  validators?: Array<(value: unknown) => string | null>;
  /** Anything else the renderer needs. Renderers + alters share this loosely. */
  [k: string]: unknown;
}

export interface StudioRoute {
  path: string;
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  component: any; // Svelte component
  /** Sidebar label. Optional — when omitted, the route exists for routing
   *  but doesn't surface in the nav (use together with `hidden` for purely
   *  programmatic child routes). */
  label?: string;
  icon?: string;
  /** Sidebar group key. Optional; extensions that don't care about
   *  grouping can leave it off. */
  category?: string;
  children?: StudioRoute[];
  /** Display under a custom heading instead of the default category. Used
   *  by extensions that want a localized group label (e.g. "Trasabilitate"). */
  parent?: string;
  /** Hide from the sidebar even when label is set. Useful for detail
   *  pages (`/items/:id`) that are reachable via in-app navigation. */
  hidden?: boolean;
}

export interface StudioFieldType {
  type: string;
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  editor: () => Promise<{ default: any }>;
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  display: () => Promise<{ default: any }>;
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  filter?: () => Promise<{ default: any }>;
}

export interface AssetPreviewHandler {
  match: (asset: { url: string; name?: string; mimeType?: string }) => boolean;
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  component: any; // Svelte component
}
