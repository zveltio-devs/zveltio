# How an extension contributes UI

> Decided 2026-11-12 (ADR 0042, amending ADR 0038). This page is the rule.
> Where today's code still differs, the **Today** column of the migration table
> says so. Read this before you write any screen for an extension.

## The model

Zveltio is built like Lego.

| Piece | What it is | Who owns it |
|---|---|---|
| Core | data, rules, actions, jobs | the engine |
| Wheels | an extension's collections, actions and **views** | the extension |
| Body | a front end over the whole build (Studio, your React app, a mobile app) | whoever builds that front end |
| Colour | theme tokens | the operator |
| Material | framework and design system | whoever builds that front end |

An extension describes **what** its screens show. Each front end decides
**how** they look, in its own framework and components. The same description
serves Studio, a React or Vue front end, a native app and an AI agent (MCP).

## The rules

1. **An extension ships UI as data only.** A view is JSON. No front-end source
   (Svelte, React, ...) and no framed document is part of the extension
   contract.
2. **A view is semantic.** It names collections, fields and actions. It never
   carries a URL, an HTTP verb, a CSS class or an icon library's name. Tone is
   semantic (`danger`, `success`, `muted`). A view names only its own
   extension's collections and actions, a dependency's action, or a collection
   of a required dependency, to show it (below); the engine's
   permission rules decide every call.
3. **A view does not restate the engine.** Forms derive from the collection or
   action schema; field types are the engine's field types. A view adds
   selection, order, grouping and the kind of view.
4. **No logic in a view.** Conditions are `{field, op, value}` with the data
   API's operators, or `any` of a few, plus a closed set of references (`$record`, `$selected`,
   `$selection`, `$param`, `$user`, `$today`). Anything computed is a server
   field or an action. An action's result is values, a view, a file, a reveal or
   a navigation, so wizards and computed screens are actions that return views.
5. **An extension is fully operable with no UI.** Everything a view does goes
   through declared collections and actions, so an agent, a native app or
   another front end reaches all of it.

## The vocabulary

Small and generic, bound to data:

| View | Shape |
|---|---|
| `list` | rows of a collection: table, cards or feed |
| `form` | create or edit a record or an action's input; line items; singleton |
| `detail` | one record, in panels |
| `board` | records grouped by a field (kanban) |
| `timeline` | records on a time axis (calendar, Gantt) |
| `tree` | records linked to a parent |
| `matrix` | rows × columns of a relation (checklists, grants) |
| `map` | records with a location |
| `stat` | a number |
| `chart` | numbers by category or over time: bars, lines, areas, a pie |
| `report` | the table an action computes |
| `files` | the engine's stored files, by folder |
| `chat` | records as messages, and a box to write the next |
| `split`, `tabs` | containers |

A new view kind enters only as a generic shape over collections, stored files and
actions, with at least one real consumer. A front end that does not know a view kind
falls back to its generic collection screen; a view may name its own fallback.

A `report` names an `action` that answers `{ rows, totals? }`: `rows` is a list of objects, `totals` one object.
`columns` says what to show of each row and `summary` what to show of `totals`; each names a `field` of the answer, with
an optional `label` and `format` (`number`, `money`, `percent` of a fraction, `date`). A column with a `collection` is
called as that collection's field of the same name, and shows its choices by their labels. `groupBy` puts the rows under
a heading at each change of that column's value, so the action answers them in that order. `prompt` asks for inputs of
the action and `pick` draws one as a picker, as on a button. A front end adds nothing up: every number shown is one the
action answered.

A `chart` is one call of the aggregate route (ADR 0050, ADR 0051), so it adds up the caller's own rows. `groupBy` names
the field whose values are the categories; with `bucket` (`day`, `week`, `month`, `year`) it is a date or datetime field cut
into periods, in the organization's zone. `values` are the series, up to eight: `count`, or `sum`, `avg`, `min` or `max` of a
numeric `field`, each with an optional `label`. All of them share one axis, so two measures of different size are two charts.
A pie has one value and no `bucket`.

```json
{
  "spec": "zveltio.view/2",
  "type": "chart",
  "collection": "invoices",
  "present": "bar",
  "groupBy": "issued_on",
  "bucket": "month",
  "values": [{ "aggregate": "sum", "field": "total" }],
  "filter": [{ "field": "status", "op": "neq", "value": "draft" }],
  "format": "money"
}
```

Every front end reads the answer the same way (`chartQuery`, `chartData` and `chartLayout` of `@zveltio/sdk/view`):

- A period with no record is drawn: zero for `count` and `sum`, a break in the line for the others. Records with no date are
  in the table only.
- Categories stand in the order of the field's declared choices, each keeping its colour, else the largest first.
- More than 12 bars or 6 slices: the smallest are added up as "Others" when every value is a `count` or a `sum`; otherwise
  they are in the table, and a line says how many.
- A pie of anything that makes no whole (a negative number, an average) is drawn as bars.

A `files` view names no collection: it is the engine's stored files as the signed-in user, who sees the files they stored, the
ones shared with the unit and the ones of records they may read (`/api/storage`). Every front end offers what that API has for
everybody: folders, upload, open, share with the unit, delete and the space used. The view adds what is the extension's:
`rowActions` on a file (`$record` is the file: `id`, `original_name`, `size`, `mimetype`, `visibility`, `created_at`), and
`mark`, a star: a marked file is a record of the extension's `collection` whose `field` is the file's id. A file that a row
action asks for (`files.prompt`) is stored in the folder on screen. With an `id`, in a `split`, choosing a file sets `$selected`.

```json
{
  "spec": "zveltio.view/2",
  "type": "files",
  "mark": { "collection": "drive_favorites", "field": "file_id", "label": "drive.favorite" },
  "rowActions": [
    {
      "action": "addVersion",
      "label": "drive.newVersion",
      "input": { "file_id": { "$record": "id" } },
      "files": { "prompt": { "input": "file", "label": "drive.file" } }
    }
  ]
}
```

A `chat` draws the records of a collection as messages, oldest first. `text` is the field with the words, `mine` the conditions
that put a message on the reader's side, `error` the field that says why an answer failed, and `busyWhen` the messages still
being written: nothing is sent meanwhile, and the page reads again until they are there. `send` runs an action with what was
written in its input `text`, beside its other `input`. The conversations are a `list` in the pane before it. With
`send.starts` a person may also write with none chosen: the inputs with no value are left out, the action begins a conversation
and answers its id in `field`, and the front end selects it in `pane`. The chat of a ticket needs no `starts`. A page opened
with the parameter `text` starts with it in the box, which is how Studio's command palette sends what was typed to a chat.

```json
{
  "type": "chat",
  "collection": "assistant_messages",
  "filter": [{ "field": "conversation_id", "op": "eq", "value": { "$selected": "conversation" } }],
  "text": "content",
  "mine": [{ "field": "role", "op": "eq", "value": "user" }],
  "error": "error",
  "busyWhen": [{ "field": "status", "op": "in", "value": ["pending", "running"] }],
  "send": {
    "action": "ask",
    "text": "content",
    "input": { "conversation_id": { "$selected": "conversation" } },
    "starts": { "pane": "conversation", "field": "conversation_id" }
  }
}
```

An engine without these two kinds refuses the view: set `zveltioMinVersion` to the first version that has them.

A page with `"home": true` in the manifest is also drawn on the home of Studio and of the App, for whoever can read what it
shows: a `chart`, a `stat`, a short `list`, or a `split` of several. Its address stays a page of its own. In the App, a person
with a layout of their own chooses it there, as any other widget.

Untrusted content is a field renderer's duty: a `richtext` value is untrusted on
display, and every front end sanitises it and shows it without scripts (a
sandboxed `srcdoc` frame or equivalent). Remote images are blocked until the
reader asks for them, for one record or, where the view's `remote` says how it is
remembered, for everything from the same source (ADR 0042 decision 10 as amended
2027-01-01). A front end that draws no images has nothing to ask. A `file` field holds
stored files by id (`{ id, name, size, type }`, a list of them with
`options.multiple`), never an address: a front end uploads through the file API
and opens a file through a signed URL, both as the user.

## Writing a view (`view/2`)

The specification is the `@zveltio/sdk/view` package: TypeScript types, a
validator and a builder, all derived from one source,
`packages/sdk/src/view/schema.ts`. The JSON Schema is published as
`@zveltio/sdk/view/schema.json` (`$id`
`https://zveltio.com/schemas/view-2.schema.json`), for editors, other front
ends and anything that generates views.

A view file sets `"spec": "zveltio.view/2"` at its top and is named by a
manifest page:

```json
{
  "spec": "zveltio.view/2",
  "type": "list",
  "title": "billing.invoices",
  "collection": "invoices",
  "fields": ["number", "customer_id", { "field": "status", "display": "badge", "tones": { "overdue": "danger" } }],
  "filter": [{ "field": "status", "op": "neq", "value": "draft" }],
  "sort": "-issued_on",
  "rowActions": [{ "action": "pay", "input": { "invoice_id": { "$record": "id" } }, "confirm": "billing.confirm.pay" }]
}
```

Or with the typed builder, which emits the same JSON:

```ts
import { $, view } from '@zveltio/sdk/view';

export default view.document(
  view.list({
    collection: 'invoices',
    fields: ['number', 'customer_id'],
    filter: [$.where('status', 'neq', 'draft')],
    rowActions: [{ action: 'pay', input: { invoice_id: $.record('id') } }],
  }),
);
```

What the specification holds:

- **Names, not addresses.** `collection`, `field` and `action` are names: a
  collection the extension declares, one of its actions, or
  `<dependency>.<action>`. Every object is closed, so a `dataSource`, an
  `endpoint`, a `class` or an `icon` is refused, not ignored.
- **A view inside another**: `tabs` lists them in `items`, `split` in `panes`. A
  pane with an `id` is what `$selected` names, and its value is the `id` of the
  record clicked there:

  ```json
  { "type": "split", "panes": [
    { "id": "folder", "type": "list", "collection": "folders", "fields": ["name"] },
    { "type": "list", "collection": "messages", "fields": ["subject"],
      "filter": [{ "field": "folder_id", "op": "eq", "value": { "$selected": "folder" } }] }
  ] }
  ```
- **A dependency's records** may stand beside your own: `collection` names one
  that an extension in `dependencies` declares, in any view that shows records
  (not one of `optionalDependencies`, which may be absent). It is read through
  the data API as the user, so each person sees what the engine's rules let
  them, or nothing. A view never writes it: a `form` on it, `create`, `edit`,
  `delete` and a `patch` are refused; a button that runs the dependency's own
  action (`"action": "crm.convertLead"`) is the way. `extension validate` reads
  the dependency's manifest and collections from its folder beside yours
  (`../crm`, or `../../finance/invoicing` for a `<category>/<name>`): outside
  the first-party repository, put a copy there. Older engines draw it too; the
  check is in the CLI.
- **Conditions** are `{ field, op, value }` with the data API's operators
  (`eq`, `neq`, `in`, `null`, ...); `in` and `not_in` take a list, `null` and
  `not_null` take no value. A value is a literal or one of the references
  `$record`, `$selected` (an earlier pane of the enclosing `split`),
  `$selection`, `$param`, `$user`, `$today`. One list gives a field and an
  operator once: the data API takes one value per pair (`{"total":{"gt":1,"lt":9}}`
  is two operators on one field and fine; `gt` twice is refused).
  In a `filter`, `field` may also name a field of a related record:
  `{ "field": "customer.city", "op": "eq", "value": "Cluj" }`, one relation deep,
  read as the data API reads it (ADR 0085): the person sees only what their access to
  both collections allows. `when`, `emphasisWhen` and `busyWhen` judge the row on
  screen, so they take its own fields only. An engine older than this one refuses the
  view: set the extension's `zveltioMinVersion`.
  All of a list must hold. An entry `{ "any": [ ... ] }` holds when at least one of
  its conditions does: "open, or due before today" is
  `{ "any": [{ "field": "status", "op": "eq", "value": "open" }, { "field": "due_on", "op": "lt", "value": { "$today": true } }] }`,
  or `$.any($.where(...), $.where(...))`. It works in `filter`, `when`,
  `emphasisWhen` and `busyWhen`, and holds conditions, not another `any`.
- **Fields** are a name, or an object that adds to it: `label`, `display`,
  `tones`, `readOnly`, `fallback`, and
  - `among` (a relation field of a form): a filter on the related collection,
    for what its picker offers; `$record` is the record as edited, so a draft
    offers the identities of its own account;
  - `suggest` (a text or `tags` field of a form):
    `{ "collection", "value", "label"? }` offers records of a collection while
    the person types, and writes the chosen one's `value`. Anything else may
    still be typed. In a `tags` field it completes the word after the last comma;
  - `remote` (a `richtext` field of a detail): whose remote images are shown
    without asking. They are always blocked first, and the person may show those
    of the record on screen. `trusted`, a `collection` and a `filter`, names the
    records that say "always" (read as the user), and `trust`, an `action` with
    its `label` and `input`, is the button that makes one. Mail's inbox keeps it
    on the sender's contact.

  An engine older than 3.0.0-beta.159 refuses these three and a button's
  `among`: set the extension's `zveltioMinVersion`.
- **Buttons** run an action (`action`, `input`, `prompt`, `confirm`, `when`),
  open a view (`navigate`, `params`) or save a form (`save`). A `prompt` asks
  only for inputs that `input` leaves open; naming a bound one is refused. An
  input is called by the `title` of its property in the action's input schema, a
  message key or text as a view's `label` is, and by its name in words when it
  has none; so are the inputs and line columns of an action `form`. A string
  input with a `maxLength` of 1000 or more and no `format` is a text of several
  lines; in a line column it keeps one. A
  `when` holds of a record, so a toolbar button with one is not drawn (a
  detail's toolbar holds of the record it shows). A button whose `input`,
  `params` or `files` holds a reference with no value yet (no row selected in
  the pane a `$selected` names) is drawn disabled and never sent; what it
  `prompt`s for is no reference, and a form's `submit` resolves on the saved
  record. An action button may add:
  - `prefill`: `{ "<input name>": <value or reference> }`, what the inputs the
    button `prompt`s for start from, so "Edit" opens with what is stored:
    `{ "title": { "$record": "title" } }`. Only an input it `prompt`s for has
    one. A reference with no value leaves its input empty and does not disable
    the button. Every answer is sent, changed or not, and one the user emptied
    is sent as `null`: an input that may be emptied is declared
    `"type": ["string", "null"]`, and any other refuses the `null` with an error;
  - `pick`: `{ "<input name>": "<collection>" }` draws that prompted input as a
    picker of the records of a collection of the extension, in the prompt
    dialog, and stores the record's id. The input must be a declared plain
    string property of the action's input (not a number, a list or a fixed set
    of choices), one the button `prompt`s for and does not bind with `input`.
    The collection is one the extension declares or one a required
    `dependencies` entry declares (an `optionalDependencies` one may be
    absent, so it is refused); `extension validate` reads the dependency's
    manifest beside it. The picker reads it through the data API as the
    user, so the engine's rules decide which records it offers. An
    action `form` takes the same `pick` for its inputs (there is no `prompt`
    or `input` on a form). A collection form needs none: its `m2o` and
    `reference` fields are drawn as the same picker;
  - `among`: `{ "<input name>": <filter> }` narrows what a `pick` offers, a
    filter on the picked collection: a message moves to a folder of its own
    account with
    `{ "folder_id": [{ "field": "account_id", "op": "eq", "value": { "$selected": "account" } }] }`.
    While a reference in it has no value the picker offers nothing. An action
    `form` and a `report` take it too. It is a help, not a rule: the action
    still checks what it is sent;
  - `busyWhen`: conditions on the same record that hold while the work the
    action started is under way (a job's status: `queued`, `sending`). The
    button is busy, and the front end reads the record again until they no
    longer hold;
  - `files`: the stored files the request hands the action, or its job
    (`$files`, ADR 0032 and 0052). `read` is a value of file ids or a `file` field's value (its
    files' ids are handed; an empty one hands nothing), `write` names the one
    file the action or its job may store (`name`, `maxBytes`), and `prompt`
    (`input`, `label`) asks the caller for one file: the front end uploads it as
    the caller and hands its id with `read` and as the input `input` (an
    import's CSV). The button does not run without it, and `input` is never
    one the button binds. The engine checks each file as the caller.
- **A detail's `onOpen`** runs an action once for each record the detail
  shows that meets its `when` (marking a message read). Its result is not
  shown; a failure is reported.
- **A form's write-only fields.** A `secret` or `password` field is served to no
  one, so `GET /api/data` names it apart, in the collection's `write_only_fields`,
  and only to who may write the collection. A form that names one draws an empty
  password input; on a stored record an empty one is kept, and "Clear" beside a
  field that is not required removes what is stored. The App's generic screens
  ask for it the same way. A list
  or a detail has nothing to show for it.
- **A form's `submit`** on a collection: an action button saves the record
  first and runs on it as saved (`$record`), so a draft is sent as written.
- **A list's own rows**: `create`, `edit` and `delete` offer the collection's
  generated form to add a record, the same form to change a row, and a delete
  after a confirm, all through the data API as the user. A record added from a
  filtered list starts with the values of the list's `eq` conditions (a task
  added on a project's page is that project's); the user may change them.
- **A move or a cell edit** (`move` of a `board`, `timeline` or `tree`; `edit`
  of a `matrix`) is a `Change`: `patch` writes the changed fields through the
  data API as the user (a `matrix` cell with no record creates one), or the
  named action runs with its `input` resolved against `$record` as the record
  *after* the change, so `{ "id": { "$record": "id" }, "to": { "$record": "status" } }`
  is the record and its new column. Without `move` or `edit` nothing moves.
- **Fields** are names; a field object adds only presentation hints
  (`label`, `display`, `tones`, `readOnly`, `fallback`: the field shown while
  this one is empty, e.g. a message's `body_text` for its `body_html`). Type,
  label and editor come from the collection. A
  form in Studio also shows the field's `description` under its input.
- **Every view kind** accepts `title`, `actions` (its toolbar), `id` and
  `fallback` (the view a front end draws when it does not know this kind).
  Only the top of a file carries `spec`; its `id` (`billing.invoices`) is what
  `navigate` and `open` name. Inside a container `id` names a pane, once.
- **An action's result** is an `ActionResult` (`$defs/ActionResult` of the JSON
  Schema), one of:

  | Result | A front end |
  |---|---|
  | `{ "view": "<view id>", "params": { ... } }` | opens that view (`params` optional, literal values, read by `$param`) |
  | `{ "view": { "type": ..., ... } }` | draws the returned view (wizards, computed screens) |
  | `{ "file": "<file id>" }` | hands the caller the stored file |
  | `{ "reveal": "<text>" }` | shows the value once (a key, a secret) |
  | `{ "redirect": "<https URL>" }` | navigates its own window there, never an iframe (an OAuth authorize page); the engine answers `502 redirect_not_allowed` unless the URL is https, carries no credentials, and its host is one the extension declares as egress and the operator consented to or bound (`egress:<host>` or a slot binding, ADR 0026; ADR 0061) |
  | anything else: a scalar, a list, an object without `view`, `file`, `reveal` or `redirect` | values; a form's `recalc` merges an object of them. The person is told only that it worked: an action that answers a question is a [`report`](#the-vocabulary) or returns `{ "view": … }` |

  The five forms are closed: `{ "view": "x.y", "extra": 1 }` is not values but
  an invalid result, and a front end reports it instead of guessing.
  `readActionResult` in `@zveltio/sdk/view` checks a result and says which it is.

Validation runs in three places, against the same schema:

| Where | When | What happens to an invalid view |
|---|---|---|
| `zveltio extension validate` | before publishing | an error: `VIEW_INVALID` for the schema, a field and operator twice in one condition list, or a `prompt` naming a bound input, a `pick` on an input that is not a declared string property of the action's input, that the button does not `prompt` for or already binds, a `facets` entry that repeats a field or is on a field the list's own `filter` constrains, a chat's `send.text` its `input` already sets; `VIEW_REFERENCE` for a collection or action the extension does not own (a required dependency's collection may be shown and picked from, never written), a `facets` entry that is not a boolean or a single-value field with declared choices (a `multiple` select is refused: `eq` cannot select one value of a list), a `$selected` with no earlier pane, a pane id used twice, a chat's `send.starts` naming no earlier pane, a `mark` in another extension's collection, a `navigate`/`open` to no view of the extension, a message key missing from `studio/messages/en.json`, a field (`fields`, `card`, `groupBy`, `location`, `filter`, `sort`, …) its collection file does not declare |
| `zveltio extension pack` | when the bundle is built | the same checks, and a page file that is missing or is not JSON; the pack stops |
| the engine | when it loads the extension | the schema only; the page is not served and the log says why. The references and the cross-key checks above are the CLI's, and the engine's permission rules decide every call at run time |

A page in any other format is an error in the first two, and is not served by the engine.

## How a front end draws a view

What every renderer does the same way is plain TypeScript in
`@zveltio/sdk/view` (`runtime.ts`), so a React or Vue front end draws a view
and only draws it. `@zveltio/sdk/view/reader` is the rest that is not drawing: `loadView` reads what a view
shows, and `ViewPage` is a page open in a browser, which reads again after a selection or an action.
`@zveltio/react` and `@zveltio/vue` are built on both, and so can a front end of yours be.

| Function | Does |
|---|---|
| `resolveValue`, `resolveInput`, `isBound` | fill `$record`, `$selected`, `$selection`, `$param`, `$user`, `$today`; unresolved while a pane has no selection; `isBound` says whether a button's references all have a value |
| `toFilter`, `toSort` | a view's conditions and sort as the data API's JSON `filter`, `sort` and `order` |
| `matches` | whether a row meets a `when`, `emphasisWhen` or `busyWhen` |
| `defaultFields`, `defaultView`, `viewFields` | the generated default list, form and detail of a collection: no system field, a list at most eight columns, a form without computed or read-only ones |
| `chatOrder`, `chatStarts`, `chatInput`, `chatStarted` | a chat's messages in order, whether what is written begins a conversation, the input it sends, and the conversation the answer names |
| `fallbackFor` | what to draw for a kind the front end does not draw: the view's `fallback`, else the generated list of its collection |
| `actionPath` | `POST /ext/<extension>/actions/<name>`, or the dependency's for `<dependency>.<action>` |
| `readActionResult` | an action's result checked against `ActionResult` (above): `navigate`, `view`, `file`, `reveal`, `redirect`, `values`, or `invalid` |

Every call is the signed-in user's: field lists come from `GET /api/data` (the
fields the caller may read, each with its `defaultValue` where it has one, which
Studio's form of a new record starts from), rows and records from the data API, actions from
`POST /ext/<extension>/actions/<name>`, and a button whose action
`GET /api/actions` does not list for the caller is not drawn. The engine's rules
decide each call; the renderer only asks.

### In React (`@zveltio/react`) and Vue (`@zveltio/vue`)

The two packages export the same names and draw the same elements, attributes and text, so one
stylesheet fits both. In Vue, `onNavigate` is the event `navigate`, and the client is the one given
to `ZveltioPlugin`.

`extensionPages(client)` lists the active extensions' `view/2` pages
(`GET /api/extensions`), each checked against the specification.
`loadView(client, extension, view, scope)` reads what a view shows, and
`ViewRenderer` draws what was read without reading anything itself, so a server
renders the same HTML a browser does. `ExtensionView` joins the two in a
browser: it reads again after a pane selection, a save or an action, and asks
`onNavigate` to open the view a `navigate` button or a `{ view: "<id>" }`
result names.

`ExtensionView`'s `locale` (the last argument of `loadView`) is the reader's language: a field and its
choices are called by their translation in it (`ro-RO`, then `ro`), else as their author named them. A
view's own `label` comes first and goes through `t`. A field with choices is drawn by their labels, and is
a list to pick from in a form.

It draws `list`, `detail`, `form`, `stat`, `chart`, `report`, `files`, `chat`, `split` and `tabs`; any other kind
through `fallbackFor`. It shows what Studio shows as not drawn yet (a collection
form's `lines`); a button's `confirm` and `files.prompt`
use the browser's own dialogs, and its `prompt` is a small form: each input is called by its `title` (else by its name in words) and typed as the action's input declares it, and one with a `pick` is a list of the first 100 records of the collection (a `form`'s `m2o`, `reference` and `pick` inputs are the same list, not a search); a list's `facets` are drawn as buttons. It carries no class names but `zv-*` hooks and a
`data-kind` on each view, so styling is the front end's. A `chart` is plain SVG with its
table: each mark carries `data-slot` (its place among eight colours) and takes `--zv-chart-1` to `--zv-chart-8`. CI draws every
`view/2` page of the extensions catalogue with both on the server, and refuses a page they draw
differently (`bun run proof:views` in `packages/sdk-react`).

### In Studio and in the App

A page whose schema has `"spec": "zveltio.view/2"` is drawn by the kit,
`packages/ui/src/view/` (ADR 0042 slice 2), in Studio at the manifest's path and
in the App at the same path under `/app` (ADR 0006): `/admin/crm` is `/app/crm`.
The table below holds for both. Each gives the renderer its own words, client and
links through `setViewHost` (`@zveltio/ui/view/host`).

In Studio and in the App the menu has one entry per extension: its first page without a `:name`
segment that the person can use, that is, a page that draws a collection they may
read or a report they may run. A page marked `"surface": "app"` is
not in Studio. A page under `/admin/data`, `/admin/pages` or `/admin/account` stays
in Studio alone, because the App has routes of its own there. Labels come in the
reader's language from the extension's `messages`; `common.*` keys are shared.

A panel, pane or tab whose collection the person may not read is left out, with its
toolbar. A page with nothing left says they have no access. A report says so itself.

In every kind an `m2o`, `reference` or `m2m` value is shown as the linked records'
names, read by id through the data API as the user, one query per collection for the
values drawn together; a record the user may not read stays its id.

| Kind | Drawn as |
|---|---|
| `list` | table, `cards` or `feed`; search, paging, `facets` (quick filters above the rows: "all" and one button per declared choice of the field, yes and no for a boolean; one value per facet at a time, added to the query as `eq` beside the list's own `filter`; not remembered across a reload), selection and bulk actions, row actions, `emphasisWhen`, `create` (the generated form in a dialog, with the labels of the list's `fields`), `edit` (the row in that form), `delete` (after a confirm), `open`; `realtime`: a realtime event on the collection (ADR 0036) reads the rows again 250 ms later, the rows staying drawn; the event is only a hint, the rows come from the data API |
| `form` | the collection's fields (or the action's input) through `SchemaForm`; a `date`, `datetime` or `time` field, or an action input with `format` `date`, `date-time` or `time`, in the browser's own input, an instant in the user's time; `tags` as words separated by commas, a `vector` as numbers separated by commas, a `location` as latitude and longitude, `json` as JSON; `record` (a reference or `singleton`), `sections`, `submit` (an action saves first), read-only fields shown as text; a `richtext` field in an editor whose content (stored or pasted) is sanitised first, with remote images blocked while editing; a `file` field as its files, an upload button and a remove per file; an `m2o` or `reference` field (and an action form's `pick` input) as a picker: it searches the related collection through the data API as the user, shows the records' labels as a matrix axis does, and stores the id, a current value the caller cannot read staying its id; on an action form, an input property that is a list of objects is a table of lines (one column per scalar property of a line, an `integer` column takes whole numbers, a line left empty is not sent, at least `minItems` filled lines and every required cell before it runs); a required object or list of scalars has no input and shows a notice, and a button's `prompt` naming one is refused; a collection form's `lines` is the same table over the records of `lines.collection` whose `fk` is the record (in `order`, at most 500; one column per editable field `lines.fields` names, else the generated form's, never `fk` or `order`; a relation column is a picker): on save the record is written first, then the lines, each step one all-or-nothing bulk request of the data API (removed lines deleted, changed ones patched with an emptied cell cleared, new ones created pointing at the record after the last `order`), and a new line with a required cell left empty refuses the save; `recalc` runs its action as the caller with its `input` resolved on the values as they are (`$record`), 400 ms after they change, never on the values as read and never twice for the same input, and merges the object it returns into the values (a read-only field shows it); `autosave` saves a stored record 800 ms after it changes and has no save button (a new record keeps its button for the first save; a save the engine refused is tried again only once the values change) |
| `detail` | its toolbar, the record's fields (a `richtext` one inert in a sandboxed frame, a `file` one as files that open), then its `panels`, all with `$record` set to it; `onOpen` |
| `stat` | `count` (the data API's total for the filter, read again after an action ran); `sum`, `avg`, `min`, `max` or `count` of a `field` from `GET /api/data/:collection/aggregate` (ADR 0050: the numbers the caller's own rows give; no rows is `—`); or an action's number: run once per input, only when `GET /api/actions` lists it for the caller, never because another action ran |
| `chart` | as an SVG with a legend, the numbers of a category under the pointer, and a table of every number; read again after an action ran |
| `report` | the inputs of `prompt` above the table, with a "Show" button; it runs on open when every required one has a value or none is asked for, then on "Show", only when `GET /api/actions` lists the action for the caller (else a line says so), never because another action ran; `summary` above the table; **Save as Excel** makes a workbook of the rows on screen in the browser: numbers and days as such, codes as text, the `groupBy` value in each row, the `summary` on a second sheet |
| `files` | the folders and files of one folder (200 at a time, then "Load more"), the way down to it, the space used, an upload of several files and a new folder; on a file the star, sharing, the view's `rowActions` and delete, each asked of the engine as the user, whose refusal is shown |
| `chat` | bubbles on two sides, the newest 100 first and "Load more" up to 500, text only; realtime and, while `busyWhen` holds, a reading every three seconds bring the answer; Enter sends, Shift+Enter is a new line; the box is there only for who may run `send.action`; words the engine refused stay in the box |
| `split`, `tabs` | their views (a `split` side by side while each pane has 17rem, else one under the other); a pane with an `id` sets `$selected` when a row is clicked |
| `board` | a column per `groupBy` value (its declared choices first, in order, then any other value, then none); `card` fields, else the first default ones; `move` by dragging a card or by its "Move to" menu (ADR 0042 slice 4) |
| `timeline` | one period at a time, with previous, today and next: `day` and `week` as an agenda, `month` (the default) as a calendar, `gantt` as a bar per record over the month; a record is named by the field `label` says, else by the first default one that is not a date or the `groupBy` (from the version after 3.0.0-beta.156, and an older engine refuses a view with `label`: set `zveltioMinVersion`); the period is part of the data API filter: with an `end`, what overlaps the period and, asked apart (the data API has no OR) and merged by id, what starts in it with an empty `end`, drawn on its start day; `move` by dropping a record on a day, or by the date in its menu (the keyboard's way), moves it, and its `end`, by whole days |
| `tree` | the records under their `parent`, named by `label`, siblings in `order`; a record whose parent the caller cannot read is a root, and a cycle in the data (A under B under A) is broken at its first record, so every record is drawn once; `move` by dropping a node on another or on the root line, or by its "Move to" menu, never into its own descendants; with `order` too, "Move up" and "Move down" swap the node's `order` with its sibling's, or, when the two are equal or empty, renumber every sibling 0..n-1 in the new order (refused while a page is not read yet); with `patch` that is one bulk update of the data API (at most 500 records, all or nothing: a row the engine refuses refuses the whole move, nothing is renumbered, and the refused rows are named), with an action one run per record, stopping at the first refusal |
| `matrix` | a grid of the `row` and `column` values the records hold (declared choices first); an axis on a relation (`m2o`, `reference`) shows the related records' labels, read by id through the data API as the user, and keeps the id of one the caller cannot read; each cell the `value`, edited in place with `edit` (a checkbox for a boolean) |
| `map` | the records with a `location` as points on a Leaflet map and as a list under it; a point or an entry sets `$selected`. The tiles come from the instance's tile server (`map_tiles` in `GET /api/settings/public`, set by the operator with `ZVELTIO_MAP_TILES`, OpenStreetMap by default; ADR 0043), never from the view; with tiles `off` it draws the list only |
| a kind of a later `view/2` | the view's `fallback`, else the generated list, under a notice |

`board`, `timeline`, `tree`, `matrix` and `map` read the data API a page at a
time at its largest size (500 records). With more, they say how many are shown
of how many and offer "Load more", which reads the next page and appends it;
nothing reads further on its own. A re-read after a write keeps the pages
already read.

Not drawn, with a notice where it appears: a `stat` other than `count` without a
`field`, and `lines` or `autosave` on an action form. Those two have no meaning
there, and `extension validate` and `pack` warn of them: an action's lines come
from its input schema, and it runs when it is submitted.

**Untrusted rich text in Studio** (`untrusted-html.ts`). A `richtext` value is
sanitised by a DOMPurify instance of its own, with a closed list of tags and
attributes (mail layout: tables, `font`, `center`; no `script`, `iframe`,
`form`, `meta`, `base`, `style`, `svg`, no `on*` attribute) and of URL schemes
(`http(s):`, `mailto:`, `tel:`, `cid:`, `#`); every remote `src`, `srcset`,
`background` and `poster` is moved aside, and a `style` holding a `(` other than
a plain colour function (`rgb()`, `hsla()`, ...) or a `\` is dropped (CSS loads
through `image-set()` or an escaped `url(` too), so opening a message does not
tell its sender. Above a value with remote images stand **Show images** and, with
the field's `remote.trust`, its button. Shown, an `<img src>` loads over https with
no referrer; the other attributes, an address without a host of its own and any
address of the instance itself (it would be fetched with the reader's session)
stay blocked. The result is drawn in an `<iframe srcdoc>` with
`sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"` (no
`allow-scripts`: nothing in it runs; the same origin only lets Studio size it)
and a `default-src 'none'` Content-Security-Policy of its own (with `img-src data:
https:` only once images are shown). Links open in a
new tab with no opener. In a list cell the value is its text.

While a button's `busyWhen` holds, Studio and the `ExtensionView` of
`@zveltio/react` and `@zveltio/vue` read the page's records again every three seconds (one timer
per page, for at most ten minutes); the button shows busy until it no longer
holds.

A form whose record is read again (after an action, or while `busyWhen`
holds) and is gone says that the action removed it, not that loading failed:
the mail `send` job deletes the draft it sent.

A row's `open` and a `navigate` go to the extension's page whose view file has
that `id`; the page path's `:name` segments are filled from the parameters and
the rest go in the query, and `$param` reads both. `open` passes the row as
`id`. A view names its target by view id only, never by path: the target is
always that extension and that view id, and each front end resolves the route
itself (Studio from the extension's pages, `@zveltio/react` and `@zveltio/vue`
through `onNavigate`). A `{ "view": "<id>" }` result names a view of the extension
whose action returned it. No view names another extension's view (ADR 0047
decision 5).

**Live preview.** *Developer → View preview* (`/admin/developer/views`) takes a
`view/2` document, shows the specification's issues as you type, and draws it
with the same renderer, on your own data and permissions. Name the extension to
run its actions.

## A screen that needs code

Some screens cannot be data: a free-form canvas (the page builder), a
third-party widget (a payment form), hardware (a fiscal printer). They are
**front-end packages**, installed at build time by whoever owns the front end.
They sit outside the extension contract: the engine and the extension know
nothing of them, and the extension must still be operable without them (rule 5).

The extension ships a view for that screen like any other, with an `id`. That
view is the screen's **fallback**: every front end without the package draws
it. A front end that has the package draws the package instead, chosen by the
view's `id`, and passes it the view's parameters. The package reaches data the
way a view does: the data API and the extension's actions, as the user.

**The example: the page builder** (ADR 0042 slice 7). `content/pages` declares
the page `/admin/pages/builder/:id` with `schemas/builder.json`, a `form` over
`pages` (title, slug, `blocks` as JSON, Save, Publish) whose `id` is
`pages.builder`. The canvas is the package `@zveltio/page-builder`
(`packages/page-builder`, ADR 0077 decision 4). Studio mounts it in
`packages/studio/src/lib/PagesBuilderScreen.svelte` and lists that in
`packages/studio/src/lib/code-screens.ts`, by extension and view id:

```ts
const SCREENS = new Map<string, CodeScreen>([
  ['content/pages pages.builder', PagesBuilderScreen], // gets { params: { id } }
  ['operations/traceability traceability.scanner', TraceabilityScannerScreen],
]);
```

The package imports nothing of Studio. Its `PageBuilder` component takes the
page id and a `host` (`@zveltio/page-builder/host`): the front end's API
client, its message accessors, a notifier and the Back link. Another Svelte
front end mounts the same component with its own.

The canvas wears the theme of the page's site: its own `theme`, else the
tenant's from `GET /api/settings/public`. The style panel offers that theme's
colours and corners first and stores them by name (`primary`, `box`), then "My
own value"; picking a background also sets the text colour the theme pairs with
it, unless the author chose one.

The key names the extension too, so another extension declaring a view with
the same `id` gets its own view, never this screen.

The extension page host (`routes/(admin)/[...extPath]`) draws a listed screen
in place of the view; without the entry, or in another front end
(`@zveltio/react` draws it in CI), the form is drawn. The package ships no
messages: it reads `pageBuilder.*` (and `common.save`, `common.saved`, `common.publish`) from the host, which in
Studio are Studio's. Its tests hold it to the page model's block list
(`@zveltio/sdk/page`). Uninstalling the extension removes the page, and so the
screen. The cost is that the canvas ships with Studio's release, not the
extension's.

**A second example: the floor scanner.** `operations/traceability` declares
`/admin/traceability/scan` as `tabs` of action forms (look up, consume, confirm
a dispatch, dispatch directly) with `id` `traceability.scanner`; each form picks
the lot from a list. Studio draws `TraceabilityScannerScreen.svelte` instead: it
opens the device's rear camera, reads the QR code of a lot label (the lot's id),
looks the lot up with the extension's `scanLot` and offers `consumeLot`,
`directDispatch` and, for the lot's invoiced dispatches still pending,
`confirmDispatch`. Those buttons are themselves a `view/2` document drawn by the
same renderer, so the screen adds the camera and nothing else. The code is
decoded in the browser (the `qr` package); no picture leaves the device.
Browsers give the camera only to a site opened over https (or `localhost`).
Without a camera, or when the user refuses it, the screen says why and the lot
is picked by its number.

## What is not part of the model

- **Extension code in the browser.** Not in the host page, not as Web
  Components, not as run-time modules.
- **HTML rendered by the engine.** The engine publishes a specification and
  serves data; presentation belongs to front ends.
- **A framed (iframe) document.** Withdrawn. It returns only if the project
  decides on a marketplace where untrusted publishers install UI code at run
  time; ADR 0042 records the preconditions.

## Developer experience

These are part of the contract, because a model nobody likes to write is not
adopted:

- default list, form and detail views generated from a collection, so you write
  only what differs;
- a typed TypeScript builder that emits the JSON;
- a live preview while you write;
- ready renderers for Svelte (Studio), React and Vue in the SDK packages.

## Migration: today vs target

| Topic | Today | Target (ADR 0042) |
|---|---|---|
| Schema format | `view/2` only, validated by the engine and the CLI (`@zveltio/sdk/view`) | the same |
| Code in a front end | none of an extension's; the page builder and the floor scanner are Studio's own front-end packages | the same |
| Renderers | Studio, `@zveltio/react` and `@zveltio/vue` (the shared runtime is in `@zveltio/sdk/view`) | Studio, `sdk-react`, `sdk-vue` |

Do not add new code pages: a screen you
cannot express is a request for a view kind or a field type.
