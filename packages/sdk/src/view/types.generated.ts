// GENERATED from src/view/schema.ts by scripts/gen-view-spec.ts — do not edit.

/** A collection or field name. */
export type Name = string;

/** One of this extension's actions, or `<dependency>.<action>` for a dependency's (ADR 0014). */
export type ActionName = string;

/** The id of a view, e.g. `mail.compose`. */
export type ViewId = string;

/** The id of a view inside a container; `$selected` names it. */
export type PaneId = string;

/** A message key of the extension, or literal text. */
export type Text = string;

/** A semantic tone; each front end picks its colours. */
export type Tone = 'neutral' | 'info' | 'success' | 'warning' | 'danger' | 'muted';

/** A value the front end fills in. Nothing else is computed in a view. */
export type Ref = {
  $record: Name;
} | {
  $selected: PaneId;
} | {
  $selection: Name;
} | {
  $param: Name;
} | {
  $user: 'id';
} | {
  $today: true;
};

export type Literal = string | number | boolean | null;

export type Value = Literal | Ref | Array<Literal | Ref>;

/** An action's input, or a view's parameters, by name. */
export type Input = Record<string, Value>;

/** A data API condition on one field; its value is shaped by the operator. */
export type Condition = {
  field: Name;
  op: 'eq' | 'neq' | 'lt' | 'lte' | 'gt' | 'gte' | 'like' | 'ilike' | 'not_contains' | 'starts_with' | 'ends_with' | 'near' | 'within';
  value: Value;
} | {
  field: Name;
  op: 'in' | 'not_in';
  value: Array<Literal | Ref> | Ref;
} | {
  field: Name;
  op: 'null' | 'not_null';
};

/** At least one of these must hold. */
export type AnyOf = {
  any: Condition[];
};

/** All must hold. */
export type Conditions = Array<Condition | AnyOf>;

/** A field of the collection, or `relation.field`: a field of the record a relation points at (ADR 0085). */
export type FilterField = string;

/** A condition the data API answers; it may ask about a related record. */
export type FilterCondition = {
  field: FilterField;
  op: 'eq' | 'neq' | 'lt' | 'lte' | 'gt' | 'gte' | 'like' | 'ilike' | 'not_contains' | 'starts_with' | 'ends_with' | 'near' | 'within';
  value: Value;
} | {
  field: FilterField;
  op: 'in' | 'not_in';
  value: Array<Literal | Ref> | Ref;
} | {
  field: FilterField;
  op: 'null' | 'not_null';
};

/** At least one of these must hold. */
export type FilterAnyOf = {
  any: FilterCondition[];
};

/** Which records are read: all must hold. */
export type Filter = Array<FilterCondition | FilterAnyOf>;

/** For an input `pick` draws as a picker: the records it offers, by input name. */
export type Among = Record<string, Filter>;

/** A field, or several; `-field` sorts descending. */
export type Sort = string | string[];

/** A field by name; its type, label and editor come from the collection. */
export type Field = Name | {
  field: Name;
  label?: Text;
  display?: 'badge' | 'flag' | 'mono' | 'elapsed';
  /** A tone per value (enum fields). */
  tones?: Record<string, Tone>;
  readOnly?: boolean;
  /** The field shown instead while this one is empty. */
  fallback?: Name;
  /** For a relation: the records its picker offers, out of those the user may read (`$record` is the record as edited). */
  among?: Filter;
  /** For a text or `tags` field: what to offer while the user types, from the records of a collection of the extension or of a required dependency. Any other text may still be typed. */
  suggest?: {
    collection: Name;
    /** The field whose value is written. */
    value: Name;
    /** The field shown beside it. */
    label?: Name;
  };
  /** For a `richtext` field: whose remote images are shown without asking. They are blocked otherwise, and the reader may show those of one record. */
  remote?: {
    /** They are shown when the collection has a record that meets this, read as the user. */
    trusted: {
      collection: Name;
      filter: Filter;
    };
    /** Offered beside the blocked images: the action that makes such a record. */
    trust?: {
      action: ActionName;
      label: Text;
      input?: Input;
    };
  };
};

export type Fields = Field[];

/** A value of a report's answer. With `collection`, it is called, and its choices are named, as that collection's field of the same name. */
export type ReportField = {
  field: Name;
  collection?: Name;
  label?: Text;
  format?: 'number' | 'money' | 'percent' | 'date';
};

/** Runs an action. */
export type ActionCall = {
  action: ActionName;
  input?: Input;
};

/** `patch` writes the record through the data API; or an action does it. */
export type Change = 'patch' | ActionCall;

export type Button = {
  action: ActionName;
  label?: Text;
  tone?: Tone;
  input?: Input;
  /** Input fields to ask for. */
  prompt?: Name[];
  /** What the inputs `prompt` asks for start from (`{ "title": { "$record": "title" } }`); the user may change them. One the user empties is sent as `null`. */
  prefill?: Input;
  /** Inputs drawn as a picker of the records of a collection of the extension or of a required dependency (`prompt` names each); the id is the value. */
  pick?: Record<string, Name>;
  among?: Among;
  confirm?: Text;
  when?: Conditions;
  /** While the record meets these, the work the action started is under way: the button is busy, and the front end reads the record again until it no longer does. */
  busyWhen?: Conditions;
  files?: FileHandoff;
} | {
  navigate: ViewId;
  params?: Input;
  label?: Text;
  when?: Conditions;
} | {
  save: true;
  label?: Text;
};

export type Buttons = Button[];

/** Stored files the caller hands the action, or its job (`$files`, ADR 0032 and 0052). */
export type FileHandoff = {
  /** File ids the job may read, or a `file` field's value (its files' ids). */
  read?: Value;
  /** Asks the caller for one file: the front end uploads it as the caller and hands its id with `read` and as the input `input`. */
  prompt?: {
    input: Name;
    label?: Text;
  };
  /** The one file the job may store. */
  write?: {
    name: Value;
    maxBytes?: Value;
  };
};

/** Rows of a collection. */
export type ListView = {
  type: 'list';
  id?: PaneId;
  title?: Text;
  /** Toolbar actions of this view; a detail's act on the record it shows (`$record`). */
  actions?: Buttons;
  /** What a front end that does not know this view kind draws instead. */
  fallback?: View;
  collection: Name;
  fields?: Fields;
  filter?: Filter;
  /** Fields drawn as quick filters: "all" and one per declared choice (true and false for a boolean), one value per field at a time. Not persisted. */
  facets?: Name[];
  sort?: Sort;
  search?: boolean;
  present?: 'table' | 'cards' | 'feed';
  pageSize?: number;
  emphasisWhen?: Conditions;
  selectable?: boolean;
  rowActions?: Buttons;
  bulkActions?: Buttons;
  /** The view a row opens. */
  open?: ViewId;
  /** Offer a form to add a record. */
  create?: boolean;
  /** Offer each row's form, to change it. */
  edit?: boolean;
  /** Offer to delete each row, after a confirm. */
  delete?: boolean;
  realtime?: boolean;
};

/** A form binds a collection or an action, never both. */
export type FormView = {
  type: 'form';
  id?: PaneId;
  title?: Text;
  /** Toolbar actions of this view; a detail's act on the record it shows (`$record`). */
  actions?: Buttons;
  /** What a front end that does not know this view kind draws instead. */
  fallback?: View;
  collection: Name;
  /** The record to edit; `singleton` for a one-row collection. */
  record?: Ref | 'singleton';
  fields?: Fields;
  sections?: Array<{
    title?: Text;
    fields: Fields;
  }>;
  /** Line items: records of another collection pointing at this one. */
  lines?: {
    collection: Name;
    fk: Name;
    fields?: Fields;
    order?: Name;
  };
  submit?: Buttons;
  /** Recomputes values on the server. */
  recalc?: ActionCall;
  autosave?: boolean;
} | {
  type: 'form';
  id?: PaneId;
  title?: Text;
  /** Toolbar actions of this view; a detail's act on the record it shows (`$record`). */
  actions?: Buttons;
  /** What a front end that does not know this view kind draws instead. */
  fallback?: View;
  action: ActionName;
  /** Inputs drawn as a picker of the records of a collection of the extension or of a required dependency; the id is the value. */
  pick?: Record<string, Name>;
  among?: Among;
  fields?: Fields;
  sections?: Array<{
    title?: Text;
    fields: Fields;
  }>;
  /** Line items: records of another collection pointing at this one. */
  lines?: {
    collection: Name;
    fk: Name;
    fields?: Fields;
    order?: Name;
  };
  submit?: Buttons;
  /** Recomputes values on the server. */
  recalc?: ActionCall;
  autosave?: boolean;
};

/** One record, in panels. */
export type DetailView = {
  type: 'detail';
  id?: PaneId;
  title?: Text;
  /** Toolbar actions of this view; a detail's act on the record it shows (`$record`). */
  actions?: Buttons;
  /** What a front end that does not know this view kind draws instead. */
  fallback?: View;
  collection: Name;
  record: Ref;
  fields?: Fields;
  panels?: View[];
  /** Runs the action when a record is shown and meets `when`, once per record; its result is not shown. */
  onOpen?: {
    action: ActionName;
    input?: Input;
    when?: Conditions;
  };
};

/** Records grouped by a field (kanban). */
export type BoardView = {
  type: 'board';
  id?: PaneId;
  title?: Text;
  /** Toolbar actions of this view; a detail's act on the record it shows (`$record`). */
  actions?: Buttons;
  /** What a front end that does not know this view kind draws instead. */
  fallback?: View;
  collection: Name;
  groupBy: Name;
  card?: Fields;
  filter?: Filter;
  move?: Change;
};

/** Records on a time axis (calendar, Gantt). */
export type TimelineView = {
  type: 'timeline';
  id?: PaneId;
  title?: Text;
  /** Toolbar actions of this view; a detail's act on the record it shows (`$record`). */
  actions?: Buttons;
  /** What a front end that does not know this view kind draws instead. */
  fallback?: View;
  collection: Name;
  start: Name;
  end?: Name;
  groupBy?: Name;
  label?: Name;
  scale?: 'day' | 'week' | 'month' | 'gantt';
  filter?: Filter;
  move?: Change;
};

/** Records linked to a parent. */
export type TreeView = {
  type: 'tree';
  id?: PaneId;
  title?: Text;
  /** Toolbar actions of this view; a detail's act on the record it shows (`$record`). */
  actions?: Buttons;
  /** What a front end that does not know this view kind draws instead. */
  fallback?: View;
  collection: Name;
  parent: Name;
  label: Name;
  order?: Name;
  move?: Change;
};

/** Rows by columns of a relation (checklists, grants). */
export type MatrixView = {
  type: 'matrix';
  id?: PaneId;
  title?: Text;
  /** Toolbar actions of this view; a detail's act on the record it shows (`$record`). */
  actions?: Buttons;
  /** What a front end that does not know this view kind draws instead. */
  fallback?: View;
  collection: Name;
  row: Name;
  column: Name;
  value: Name;
  edit?: Change;
};

/** Records with a location. */
export type MapView = {
  type: 'map';
  id?: PaneId;
  title?: Text;
  /** Toolbar actions of this view; a detail's act on the record it shows (`$record`). */
  actions?: Buttons;
  /** What a front end that does not know this view kind draws instead. */
  fallback?: View;
  collection: Name;
  location: Name;
  label?: Name;
  filter?: Filter;
};

/** A number. */
export type StatView = {
  type: 'stat';
  id?: PaneId;
  title?: Text;
  /** Toolbar actions of this view; a detail's act on the record it shows (`$record`). */
  actions?: Buttons;
  /** What a front end that does not know this view kind draws instead. */
  fallback?: View;
  source: {
    collection: Name;
    aggregate: 'count' | 'sum' | 'avg' | 'min' | 'max';
    field?: Name;
    filter?: Filter;
  } | ActionCall;
  format?: 'number' | 'money' | 'progress' | 'elapsed';
  tone?: Tone;
};

/** One series of a chart: a number per category. */
export type ChartValue = {
  aggregate: 'count' | 'sum' | 'avg' | 'min' | 'max';
  /** A numeric field; only `count` goes without one. */
  field?: Name;
  label?: Text;
};

/** Numbers of a collection by category or over time, from one aggregate call. All its values share one axis. */
export type ChartView = {
  type: 'chart';
  id?: PaneId;
  title?: Text;
  /** Toolbar actions of this view; a detail's act on the record it shows (`$record`). */
  actions?: Buttons;
  /** What a front end that does not know this view kind draws instead. */
  fallback?: View;
  collection: Name;
  present: 'bar' | 'line' | 'area' | 'pie';
  /** The field whose values are the categories. */
  groupBy: Name;
  /** Makes `groupBy`, a date or datetime field, a time axis cut in these periods. */
  bucket?: 'day' | 'week' | 'month' | 'year';
  /** The series; a pie has one. */
  values: ChartValue[];
  filter?: Conditions;
  format?: 'number' | 'money';
};

/** A table an action computes (a trial balance, a statement). The action answers `{ rows, totals? }`: `rows` a list of objects, `totals` one object. */
export type ReportView = {
  type: 'report';
  id?: PaneId;
  title?: Text;
  /** Toolbar actions of this view; a detail's act on the record it shows (`$record`). */
  actions?: Buttons;
  /** What a front end that does not know this view kind draws instead. */
  fallback?: View;
  action: ActionName;
  input?: Input;
  /** Input fields to ask for, above the table. */
  prompt?: Name[];
  /** Inputs drawn as a picker of the records of a collection of the extension or of a required dependency (`prompt` names each); the id is the value. */
  pick?: Record<string, Name>;
  among?: Among;
  /** What it shows of each row. */
  columns: ReportField[];
  /** The column whose value heads each run of rows, in the order they came. */
  groupBy?: Name;
  /** What it shows of `totals`. */
  summary?: ReportField[];
};

/** The engine's stored files, by folder, as the signed-in user. The front end offers what the file API has for everybody: folders, upload, open, share with the unit, delete and the space used. */
export type FilesView = {
  type: 'files';
  id?: PaneId;
  title?: Text;
  /** Toolbar actions of this view; a detail's act on the record it shows (`$record`). */
  actions?: Buttons;
  /** What a front end that does not know this view kind draws instead. */
  fallback?: View;
  /** The extension's actions on a file. `$record` is the file: `id`, `original_name`, `size`, `mimetype`, `visibility`, `created_at`. */
  rowActions?: Buttons;
  /** A star on a file. A marked file is a record of the extension's collection whose `field` is the file's id. */
  mark?: {
    collection: Name;
    field: Name;
    /** What the star means: `Favourite`. */
    label: Text;
  };
};

/** The records of a collection as messages, oldest first, and a box to write the next one. */
export type ChatView = {
  type: 'chat';
  id?: PaneId;
  title?: Text;
  /** Toolbar actions of this view; a detail's act on the record it shows (`$record`). */
  actions?: Buttons;
  /** What a front end that does not know this view kind draws instead. */
  fallback?: View;
  collection: Name;
  filter?: Filter;
  /** The field with the words. */
  text: Name;
  /** The messages on the reader's side; the others are on the other side. */
  mine?: Conditions;
  /** The field shown, when it has a value, as why an answer failed. */
  error?: Name;
  /** The messages still being written: nothing is sent meanwhile. */
  busyWhen?: Conditions;
  /** Runs the action with what was written. */
  send: {
    action: ActionName;
    /** The input that takes what was written. */
    text: Name;
    input?: Input;
    /** Lets a conversation begin with none selected: the inputs with no value are left out, and the answer's `field` is selected in the pane. */
    starts?: {
      /** The earlier pane with the conversations. */
      pane: PaneId;
      /** The conversation's id in the answer. */
      field: Name;
    };
  };
};

/** Panes side by side; a later pane filters on `$selected` of an earlier one. */
export type SplitView = {
  type: 'split';
  id?: PaneId;
  title?: Text;
  /** Toolbar actions of this view; a detail's act on the record it shows (`$record`). */
  actions?: Buttons;
  /** What a front end that does not know this view kind draws instead. */
  fallback?: View;
  panes: View[];
};

/** Views as tabs. */
export type TabsView = {
  type: 'tabs';
  id?: PaneId;
  title?: Text;
  /** Toolbar actions of this view; a detail's act on the record it shows (`$record`). */
  actions?: Buttons;
  /** What a front end that does not know this view kind draws instead. */
  fallback?: View;
  items: View[];
};

export type View = ListView | FormView | DetailView | BoardView | TimelineView | TreeView | MatrixView | MapView | StatView | ChartView | ReportView | FilesView | ChatView | SplitView | TabsView;

/** What an action returns, as a front end reads it (ADR 0042 decision 4). An object with `view`, `file`, `reveal` or `redirect` is one of the closed forms; anything else is values. */
export type ActionResult = {
  view: ViewId;
  /** The parameters it is opened with (`$param`). */
  params?: Record<string, Literal>;
} | {
  view: View;
} | {
  file: string;
} | {
  reveal: string;
} | {
  redirect: string;
} | ActionValues;

/** Values: a scalar, a list, or an object without `view`, `file`, `reveal` or `redirect` (a form `recalc` merges an object of them). */
export type ActionValues = string | number | boolean | null | unknown[] | {
  view?: never;
  file?: never;
  reveal?: never;
  redirect?: never;
  [key: string]: unknown;
};
