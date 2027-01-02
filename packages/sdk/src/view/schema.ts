/**
 * `zveltio.view/2` — the specification of an extension's views (ADR 0042).
 *
 * THE SINGLE SOURCE. `scripts/gen-view-spec.ts` derives from this object the
 * TypeScript types (`types.generated.ts`) and the published JSON Schema
 * (`packages/sdk/schemas/view-2.schema.json`); `bun run check:view-spec` fails
 * when either is stale. Edit here, then run `bun run scripts/gen-view-spec.ts`.
 *
 * A view is semantic: it names collections, fields and actions, never a URL,
 * an HTTP verb, a CSS class, an icon or an expression. Every object is closed
 * (`additionalProperties: false`), so a key the vocabulary does not have — a
 * `dataSource`, an `endpoint`, a `class` — is refused rather than ignored.
 * Additions inside `view/2` are new optional keys or view kinds; removing or
 * narrowing anything is `view/3`.
 */

import type { FilterOp } from '../extension/index.js';

export const VIEW_SPEC = 'zveltio.view/2';

/** The data API's filter operators: a view's conditions use exactly these. */
const FILTER_OPS = [
  'eq',
  'neq',
  'lt',
  'lte',
  'gt',
  'gte',
  'like',
  'ilike',
  'not_contains',
  'starts_with',
  'ends_with',
  'in',
  'not_in',
  'null',
  'not_null',
  'near',
  'within',
] as const satisfies readonly FilterOp[];
// A data API operator added to `FilterOp` and not here fails to compile.
type _AllFilterOps = Exclude<FilterOp, (typeof FILTER_OPS)[number]> extends never ? true : never;
const _allFilterOps: _AllFilterOps = true;
void _allFilterOps;

const LIST_OPS: readonly string[] = ['in', 'not_in'];
const NULL_OPS: readonly string[] = ['null', 'not_null'];

type Schema = Record<string, unknown>;

const ref = (name: string): Schema => ({ $ref: `#/$defs/${name}` });
const arrayOf = (items: Schema, minItems?: number): Schema =>
  minItems === undefined ? { type: 'array', items } : { type: 'array', items, minItems };
const closed = (description: string, properties: Schema, required: string[] = []): Schema => ({
  type: 'object',
  description,
  properties,
  ...(required.length > 0 ? { required } : {}),
  additionalProperties: false,
});

/** A condition on `field`: what a `when` asks of a row, and what a `filter` asks the data API. */
const condition = (description: string, field: string): Schema => ({
  description,
  anyOf: [
    closed(
      'Compares the field with a value.',
      {
        field: ref(field),
        op: { enum: FILTER_OPS.filter((o) => !LIST_OPS.includes(o) && !NULL_OPS.includes(o)) },
        value: ref('Value'),
      },
      ['field', 'op', 'value'],
    ),
    closed(
      'The field is (not) one of a list.',
      {
        field: ref(field),
        op: { enum: [...LIST_OPS] },
        value: { anyOf: [arrayOf({ anyOf: [ref('Literal'), ref('Ref')] }), ref('Ref')] },
      },
      ['field', 'op', 'value'],
    ),
    closed('The field is (not) empty.', { field: ref(field), op: { enum: [...NULL_OPS] } }, [
      'field',
      'op',
    ]),
  ],
});

/** Keys every view kind accepts. */
const common: Schema = {
  id: ref('PaneId'),
  title: ref('Text'),
  actions: {
    ...ref('Buttons'),
    description: "Toolbar actions of this view; a detail's act on the record it shows (`$record`).",
  },
  fallback: {
    ...ref('View'),
    description: 'What a front end that does not know this view kind draws instead.',
  },
};

const kind = (type: string, description: string, properties: Schema, required: string[]) =>
  closed(description, { type: { const: type }, ...common, ...properties }, ['type', ...required]);

/** What both forms (collection-bound, action-bound) accept. */
const formProps: Schema = {
  fields: ref('Fields'),
  sections: arrayOf(
    closed('A titled group of fields.', { title: ref('Text'), fields: ref('Fields') }, ['fields']),
    1,
  ),
  lines: closed(
    'Line items: records of another collection pointing at this one.',
    { collection: ref('Name'), fk: ref('Name'), fields: ref('Fields'), order: ref('Name') },
    ['collection', 'fk'],
  ),
  submit: ref('Buttons'),
  recalc: { ...ref('ActionCall'), description: 'Recomputes values on the server.' },
  autosave: { type: 'boolean' },
};

const VIEW_KINDS = [
  'ListView',
  'FormView',
  'DetailView',
  'BoardView',
  'TimelineView',
  'TreeView',
  'MatrixView',
  'MapView',
  'StatView',
  'ChartView',
  'ReportView',
  'FilesView',
  'ChatView',
  'SplitView',
  'TabsView',
] as const;

const defs: Record<string, Schema> = {
  Name: {
    type: 'string',
    pattern: '^[a-z][a-z0-9_]*$',
    maxLength: 63,
    description: 'A collection or field name.',
  },
  ActionName: {
    type: 'string',
    pattern: '^([a-z][a-z0-9-]*(/[a-z][a-z0-9-]*)*\\.)?[a-z][a-zA-Z0-9]*$',
    description:
      "One of this extension's actions, or `<dependency>.<action>` for a dependency's (ADR 0014).",
  },
  ViewId: {
    type: 'string',
    pattern: '^[a-z][a-z0-9-]*(\\.[a-z][a-zA-Z0-9-]*)*$',
    description: 'The id of a view, e.g. `mail.compose`.',
  },
  PaneId: {
    type: 'string',
    pattern: '^[a-z][a-zA-Z0-9_]*$',
    description: 'The id of a view inside a container; `$selected` names it.',
  },
  Text: {
    type: 'string',
    minLength: 1,
    maxLength: 200,
    description: 'A message key of the extension, or literal text.',
  },
  Tone: {
    enum: ['neutral', 'info', 'success', 'warning', 'danger', 'muted'],
    description: 'A semantic tone; each front end picks its colours.',
  },
  Ref: {
    description: 'A value the front end fills in. Nothing else is computed in a view.',
    anyOf: [
      closed('A field of the current record.', { $record: ref('Name') }, ['$record']),
      closed('The id of the record selected in a pane.', { $selected: ref('PaneId') }, [
        '$selected',
      ]),
      closed('A field of every selected record (bulk actions).', { $selection: ref('Name') }, [
        '$selection',
      ]),
      closed('A parameter the view was opened with.', { $param: ref('Name') }, ['$param']),
      closed("The signed-in user's id.", { $user: { const: 'id' } }, ['$user']),
      closed("Today's date.", { $today: { const: true } }, ['$today']),
    ],
  },
  Literal: { type: ['string', 'number', 'boolean', 'null'] },
  Value: {
    anyOf: [ref('Literal'), ref('Ref'), arrayOf({ anyOf: [ref('Literal'), ref('Ref')] })],
  },
  Input: {
    type: 'object',
    description: "An action's input, or a view's parameters, by name.",
    additionalProperties: ref('Value'),
  },
  Condition: condition(
    'A data API condition on one field; its value is shaped by the operator.',
    'Name',
  ),
  AnyOf: closed('At least one of these must hold.', { any: arrayOf(ref('Condition'), 1) }, ['any']),
  Conditions: {
    ...arrayOf({ anyOf: [ref('Condition'), ref('AnyOf')] }, 1),
    description: 'All must hold.',
  },
  FilterField: {
    type: 'string',
    pattern: '^[a-z][a-z0-9_]*(\\.[a-z][a-z0-9_]*)?$',
    maxLength: 127,
    description:
      'A field of the collection, or `relation.field`: a field of the record a relation points at (ADR 0085).',
  },
  FilterCondition: condition(
    'A condition the data API answers; it may ask about a related record.',
    'FilterField',
  ),
  FilterAnyOf: closed(
    'At least one of these must hold.',
    { any: arrayOf(ref('FilterCondition'), 1) },
    ['any'],
  ),
  Filter: {
    ...arrayOf({ anyOf: [ref('FilterCondition'), ref('FilterAnyOf')] }, 1),
    description: 'Which records are read: all must hold.',
  },
  Among: {
    type: 'object',
    description: 'For an input `pick` draws as a picker: the records it offers, by input name.',
    additionalProperties: ref('Filter'),
  },
  Sort: {
    description: 'A field, or several; `-field` sorts descending.',
    anyOf: [
      { type: 'string', pattern: '^-?[a-z][a-z0-9_]*$' },
      arrayOf({ type: 'string', pattern: '^-?[a-z][a-z0-9_]*$' }, 1),
    ],
  },
  Field: {
    description: 'A field by name; its type, label and editor come from the collection.',
    anyOf: [
      ref('Name'),
      closed(
        'A field with presentation hints.',
        {
          field: ref('Name'),
          label: ref('Text'),
          display: { enum: ['badge', 'flag', 'mono', 'elapsed'] },
          tones: {
            type: 'object',
            description: 'A tone per value (enum fields).',
            additionalProperties: ref('Tone'),
          },
          readOnly: { type: 'boolean' },
          fallback: {
            ...ref('Name'),
            description: 'The field shown instead while this one is empty.',
          },
          among: {
            ...ref('Filter'),
            description:
              'For a relation: the records its picker offers, out of those the user may read (`$record` is the record as edited).',
          },
          suggest: closed(
            'For a text or `tags` field: what to offer while the user types, from the records of a collection of the extension or of a required dependency. Any other text may still be typed.',
            {
              collection: ref('Name'),
              value: { ...ref('Name'), description: 'The field whose value is written.' },
              label: { ...ref('Name'), description: 'The field shown beside it.' },
            },
            ['collection', 'value'],
          ),
          remote: closed(
            'For a `richtext` field: whose remote images are shown without asking. They are blocked otherwise, and the reader may show those of one record.',
            {
              trusted: closed(
                'They are shown when the collection has a record that meets this, read as the user.',
                { collection: ref('Name'), filter: ref('Filter') },
                ['collection', 'filter'],
              ),
              trust: closed(
                'Offered beside the blocked images: the action that makes such a record.',
                { action: ref('ActionName'), label: ref('Text'), input: ref('Input') },
                ['action', 'label'],
              ),
            },
            ['trusted'],
          ),
        },
        ['field'],
      ),
    ],
  },
  Fields: arrayOf(ref('Field'), 1),
  ReportField: closed(
    "A value of a report's answer. With `collection`, it is called, and its choices are named, as that collection's field of the same name.",
    {
      field: ref('Name'),
      collection: ref('Name'),
      label: ref('Text'),
      format: { enum: ['number', 'money', 'percent', 'date'] },
    },
    ['field'],
  ),
  ActionCall: closed('Runs an action.', { action: ref('ActionName'), input: ref('Input') }, [
    'action',
  ]),
  Change: {
    description: '`patch` writes the record through the data API; or an action does it.',
    anyOf: [{ const: 'patch' }, ref('ActionCall')],
  },
  Button: {
    anyOf: [
      closed(
        'Runs an action.',
        {
          action: ref('ActionName'),
          label: ref('Text'),
          tone: ref('Tone'),
          input: ref('Input'),
          prompt: { ...arrayOf(ref('Name'), 1), description: 'Input fields to ask for.' },
          prefill: {
            ...ref('Input'),
            description:
              'What the inputs `prompt` asks for start from (`{ "title": { "$record": "title" } }`); the user may change them. One the user empties is sent as `null`.',
          },
          pick: {
            type: 'object',
            description:
              'Inputs drawn as a picker of the records of a collection of the extension or of a required dependency (`prompt` names each); the id is the value.',
            additionalProperties: ref('Name'),
          },
          among: ref('Among'),
          confirm: ref('Text'),
          when: ref('Conditions'),
          busyWhen: {
            ...ref('Conditions'),
            description:
              'While the record meets these, the work the action started is under way: the button is busy, and the front end reads the record again until it no longer does.',
          },
          files: ref('FileHandoff'),
        },
        ['action'],
      ),
      closed(
        'Opens another view.',
        {
          navigate: ref('ViewId'),
          params: ref('Input'),
          label: ref('Text'),
          when: ref('Conditions'),
        },
        ['navigate'],
      ),
      closed('Saves the form.', { save: { const: true }, label: ref('Text') }, ['save']),
    ],
  },
  Buttons: arrayOf(ref('Button'), 1),
  FileHandoff: closed(
    'Stored files the caller hands the action, or its job (`$files`, ADR 0032 and 0052).',
    {
      read: {
        ...ref('Value'),
        description: "File ids the job may read, or a `file` field's value (its files' ids).",
      },
      prompt: closed(
        'Asks the caller for one file: the front end uploads it as the caller and hands its id with `read` and as the input `input`.',
        { input: ref('Name'), label: ref('Text') },
        ['input'],
      ),
      write: closed(
        'The one file the job may store.',
        { name: ref('Value'), maxBytes: ref('Value') },
        ['name'],
      ),
    },
  ),
  ListView: kind(
    'list',
    'Rows of a collection.',
    {
      collection: ref('Name'),
      fields: ref('Fields'),
      filter: ref('Filter'),
      facets: {
        ...arrayOf(ref('Name'), 1),
        description:
          'Fields drawn as quick filters: "all" and one per declared choice (true and false for a boolean), one value per field at a time. Not persisted.',
      },
      sort: ref('Sort'),
      search: { type: 'boolean' },
      present: { enum: ['table', 'cards', 'feed'] },
      pageSize: { type: 'integer', minimum: 1, maximum: 500 },
      emphasisWhen: ref('Conditions'),
      selectable: { type: 'boolean' },
      rowActions: ref('Buttons'),
      bulkActions: ref('Buttons'),
      open: { ...ref('ViewId'), description: 'The view a row opens.' },
      create: { type: 'boolean', description: 'Offer a form to add a record.' },
      edit: { type: 'boolean', description: "Offer each row's form, to change it." },
      delete: { type: 'boolean', description: 'Offer to delete each row, after a confirm.' },
      realtime: { type: 'boolean' },
    },
    ['collection'],
  ),
  FormView: {
    description: 'A form binds a collection or an action, never both.',
    anyOf: [
      kind(
        'form',
        'Create or edit a record of a collection.',
        {
          collection: ref('Name'),
          record: {
            description: 'The record to edit; `singleton` for a one-row collection.',
            anyOf: [ref('Ref'), { const: 'singleton' }],
          },
          ...formProps,
        },
        ['collection'],
      ),
      kind(
        'form',
        "Fill an action's input; submitting runs the action.",
        {
          action: ref('ActionName'),
          pick: {
            type: 'object',
            description:
              'Inputs drawn as a picker of the records of a collection of the extension or of a required dependency; the id is the value.',
            additionalProperties: ref('Name'),
          },
          among: ref('Among'),
          ...formProps,
        },
        ['action'],
      ),
    ],
  },
  DetailView: kind(
    'detail',
    'One record, in panels.',
    {
      collection: ref('Name'),
      record: ref('Ref'),
      fields: ref('Fields'),
      panels: arrayOf(ref('View'), 1),
      onOpen: closed(
        'Runs the action when a record is shown and meets `when`, once per record; its result is not shown.',
        { action: ref('ActionName'), input: ref('Input'), when: ref('Conditions') },
        ['action'],
      ),
    },
    ['collection', 'record'],
  ),
  BoardView: kind(
    'board',
    'Records grouped by a field (kanban).',
    {
      collection: ref('Name'),
      groupBy: ref('Name'),
      card: ref('Fields'),
      filter: ref('Filter'),
      move: ref('Change'),
    },
    ['collection', 'groupBy'],
  ),
  TimelineView: kind(
    'timeline',
    'Records on a time axis (calendar, Gantt).',
    {
      collection: ref('Name'),
      start: ref('Name'),
      end: ref('Name'),
      groupBy: ref('Name'),
      label: ref('Name'),
      scale: { enum: ['day', 'week', 'month', 'gantt'] },
      filter: ref('Filter'),
      move: ref('Change'),
    },
    ['collection', 'start'],
  ),
  TreeView: kind(
    'tree',
    'Records linked to a parent.',
    {
      collection: ref('Name'),
      parent: ref('Name'),
      label: ref('Name'),
      order: ref('Name'),
      move: ref('Change'),
    },
    ['collection', 'parent', 'label'],
  ),
  MatrixView: kind(
    'matrix',
    'Rows by columns of a relation (checklists, grants).',
    {
      collection: ref('Name'),
      row: ref('Name'),
      column: ref('Name'),
      value: ref('Name'),
      edit: ref('Change'),
    },
    ['collection', 'row', 'column', 'value'],
  ),
  MapView: kind(
    'map',
    'Records with a location.',
    {
      collection: ref('Name'),
      location: ref('Name'),
      label: ref('Name'),
      filter: ref('Filter'),
    },
    ['collection', 'location'],
  ),
  StatView: kind(
    'stat',
    'A number.',
    {
      source: {
        anyOf: [
          closed(
            'An aggregate over a collection.',
            {
              collection: ref('Name'),
              aggregate: { enum: ['count', 'sum', 'avg', 'min', 'max'] },
              field: ref('Name'),
              filter: ref('Filter'),
            },
            ['collection', 'aggregate'],
          ),
          ref('ActionCall'),
        ],
      },
      format: { enum: ['number', 'money', 'progress', 'elapsed'] },
      tone: ref('Tone'),
    },
    ['source'],
  ),
  ChartValue: closed(
    'One series of a chart: a number per category.',
    {
      aggregate: { enum: ['count', 'sum', 'avg', 'min', 'max'] },
      field: { ...ref('Name'), description: 'A numeric field; only `count` goes without one.' },
      label: ref('Text'),
    },
    ['aggregate'],
  ),
  ChartView: kind(
    'chart',
    'Numbers of a collection by category or over time, from one aggregate call. All its values share one axis.',
    {
      collection: ref('Name'),
      present: { enum: ['bar', 'line', 'area', 'pie'] },
      groupBy: { ...ref('Name'), description: 'The field whose values are the categories.' },
      bucket: {
        enum: ['day', 'week', 'month', 'year'],
        description: 'Makes `groupBy`, a date or datetime field, a time axis cut in these periods.',
      },
      values: { ...arrayOf(ref('ChartValue'), 1), description: 'The series; a pie has one.' },
      filter: ref('Conditions'),
      format: { enum: ['number', 'money'] },
    },
    ['collection', 'present', 'groupBy', 'values'],
  ),
  ReportView: kind(
    'report',
    'A table an action computes (a trial balance, a statement). The action answers `{ rows, totals? }`: `rows` a list of objects, `totals` one object.',
    {
      action: ref('ActionName'),
      input: ref('Input'),
      prompt: {
        ...arrayOf(ref('Name'), 1),
        description: 'Input fields to ask for, above the table.',
      },
      pick: {
        type: 'object',
        description:
          'Inputs drawn as a picker of the records of a collection of the extension or of a required dependency (`prompt` names each); the id is the value.',
        additionalProperties: ref('Name'),
      },
      among: ref('Among'),
      columns: { ...arrayOf(ref('ReportField'), 1), description: 'What it shows of each row.' },
      groupBy: {
        ...ref('Name'),
        description: 'The column whose value heads each run of rows, in the order they came.',
      },
      summary: { ...arrayOf(ref('ReportField'), 1), description: 'What it shows of `totals`.' },
    },
    ['action', 'columns'],
  ),
  FilesView: kind(
    'files',
    "The engine's stored files, by folder, as the signed-in user. The front end offers what the file API has for everybody: folders, upload, open, share with the unit, delete and the space used.",
    {
      rowActions: {
        ...ref('Buttons'),
        description:
          "The extension's actions on a file. `$record` is the file: `id`, `original_name`, `size`, `mimetype`, `visibility`, `created_at`.",
      },
      mark: closed(
        "A star on a file. A marked file is a record of the extension's collection whose `field` is the file's id.",
        {
          collection: ref('Name'),
          field: ref('Name'),
          label: { ...ref('Text'), description: 'What the star means: `Favourite`.' },
        },
        ['collection', 'field', 'label'],
      ),
    },
    [],
  ),
  ChatView: kind(
    'chat',
    'The records of a collection as messages, oldest first, and a box to write the next one.',
    {
      collection: ref('Name'),
      filter: ref('Filter'),
      text: { ...ref('Name'), description: 'The field with the words.' },
      mine: {
        ...ref('Conditions'),
        description: "The messages on the reader's side; the others are on the other side.",
      },
      error: {
        ...ref('Name'),
        description: 'The field shown, when it has a value, as why an answer failed.',
      },
      busyWhen: {
        ...ref('Conditions'),
        description: 'The messages still being written: nothing is sent meanwhile.',
      },
      send: closed(
        'Runs the action with what was written.',
        {
          action: ref('ActionName'),
          text: { ...ref('Name'), description: 'The input that takes what was written.' },
          input: ref('Input'),
          starts: closed(
            "Lets a conversation begin with none selected: the inputs with no value are left out, and the answer's `field` is selected in the pane.",
            {
              pane: { ...ref('PaneId'), description: 'The earlier pane with the conversations.' },
              field: { ...ref('Name'), description: "The conversation's id in the answer." },
            },
            ['pane', 'field'],
          ),
        },
        ['action', 'text'],
      ),
    },
    ['collection', 'text', 'send'],
  ),
  SplitView: kind(
    'split',
    'Panes side by side; a later pane filters on `$selected` of an earlier one.',
    { panes: arrayOf(ref('View'), 2) },
    ['panes'],
  ),
  TabsView: kind('tabs', 'Views as tabs.', { items: arrayOf(ref('View'), 1) }, ['items']),
  View: { anyOf: VIEW_KINDS.map(ref) },
  ActionResult: {
    description:
      'What an action returns, as a front end reads it (ADR 0042 decision 4). An object with `view`, `file`, `reveal` or `redirect` is one of the closed forms; anything else is values.',
    anyOf: [
      closed(
        'Opens a view (a navigation).',
        {
          view: ref('ViewId'),
          params: {
            type: 'object',
            description: 'The parameters it is opened with (`$param`).',
            additionalProperties: ref('Literal'),
          },
        },
        ['view'],
      ),
      closed('Draws this view (wizards, computed screens).', { view: ref('View') }, ['view']),
      closed('Hands the caller a stored file.', { file: { type: 'string', minLength: 1 } }, [
        'file',
      ]),
      closed(
        'Shows a value once (a key, a secret).',
        { reveal: { type: 'string', minLength: 1 } },
        ['reveal'],
      ),
      closed(
        'Sends the browser, top-level, to an https URL on a host the operator named for the extension (ADR 0061); the engine refuses any other.',
        { redirect: { type: 'string', pattern: '^https://' } },
        ['redirect'],
      ),
      ref('ActionValues'),
    ],
  },
  ActionValues: {
    description:
      'Values: a scalar, a list, or an object without `view`, `file`, `reveal` or `redirect` (a form `recalc` merges an object of them).',
    anyOf: [
      { type: ['string', 'number', 'boolean', 'null'] },
      { type: 'array', items: {} },
      {
        type: 'object',
        properties: {
          view: { not: {} },
          file: { not: {} },
          reveal: { not: {} },
          redirect: { not: {} },
        },
      },
    ],
  },
};

/**
 * The top of a file: a view kind with `spec` required and `id` a `ViewId`
 * (what `navigate` and `open` name). Nested views carry neither.
 */
const asDocument = (s: Schema): Schema =>
  Array.isArray(s.anyOf)
    ? { ...s, anyOf: (s.anyOf as Schema[]).map(asDocument) }
    : {
        ...s,
        properties: {
          spec: { const: VIEW_SPEC },
          ...(s.properties as Schema),
          id: { ...ref('ViewId'), description: 'Names this file for `navigate` and `open`.' },
        },
        required: ['spec', ...((s.required ?? []) as string[])],
      };

export const VIEW_SCHEMA: Schema = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://zveltio.com/schemas/view-2.schema.json',
  title: VIEW_SPEC,
  description:
    "An extension's view (ADR 0042): what a screen shows, bound by name to the extension's collections and actions. Each front end draws it in its own way.",
  anyOf: VIEW_KINDS.map((k) => asDocument(defs[k] as Schema)),
  $defs: defs,
};
