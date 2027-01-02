// `zveltio.view/2` (ADR 0042): the validator the CLI runs at validate and pack,
// the builder, and what the schema cannot see (names, panes, keys).
// `fixtures/view-2.json` is shared with the engine's test, which runs the same
// documents through its own check of the published JSON Schema.
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  $,
  facetOptions,
  fieldChoices,
  fieldLabel,
  isViewDocument,
  pickIssues,
  readReport,
  reportGroups,
  reportNumber,
  VIEW_SPEC,
  validateView,
  view,
  viewNameIssues,
  filterValues,
  toFilter,
  withFacets,
} from '../view/index.js';
// Parsed, not imported: an import would turn the `__proto__` key into a prototype.
// Resolved through src/ so the copy tsc compiles into dist/tests finds it too.
const fixtures = JSON.parse(
  readFileSync(join(import.meta.dir, '../../src/tests/fixtures/view-2.json'), 'utf8'),
) as {
  valid: Record<string, unknown>;
  invalid: Record<string, unknown>;
};

const issues = (input: unknown) => {
  const r = validateView(input);
  return r.ok ? [] : r.issues;
};
const paths = (input: unknown) => issues(input).map((i) => i.path);

describe('validateView', () => {
  for (const [name, doc] of Object.entries(fixtures.valid)) {
    it(`accepts: ${name}`, () => expect(issues(doc)).toEqual([]));
  }
  for (const [name, doc] of Object.entries(fixtures.invalid)) {
    it(`refuses: ${name}`, () => expect(issues(doc)).not.toEqual([]));
  }

  // The broken fixture: a view/1 page written as if it were view/2. Without the
  // validation every key below would reach a renderer.
  it('names each key that is not part of the vocabulary', () => {
    expect(paths(fixtures.invalid['view/1 habits'])).toEqual([
      '/dataSource',
      '/fields/0/class',
      '/rowActions/0/icon',
    ]);
    expect(paths(fixtures.invalid['unknown key deep in a panel'])).toEqual([
      '/panes/1/panels/0/endpoint',
    ]);
  });

  it('refuses keys an object inherits', () => {
    for (const key of ['constructor', 'toString', '__proto__']) {
      expect(paths(fixtures.invalid[key])).toEqual([`/${key}`]);
    }
  });

  it('shapes a condition by its operator', () => {
    expect(paths(fixtures.invalid['in without a list'])).toEqual(['/filter/0/value']);
    expect(paths(fixtures.invalid['null with a value'])).toEqual(['/filter/0/value']);
    expect(paths(fixtures.invalid['eq without a value'])).toEqual(['/filter/0']);
  });

  it('names the kind the type names, and the missing key', () => {
    expect(issues(fixtures.invalid['detail without a record'])).toEqual([
      { path: '', message: 'needs "record"' },
    ]);
    expect(paths(fixtures.invalid['an unknown kind'])[0]).toBe('/type');
  });

  it('a view/1 schema is not a view/2 document', () => {
    const v1 = { sduiSchema: 1, title: 't', resources: [{ id: 'r', dataSource: '/ext/x/r' }] };
    expect(isViewDocument(v1)).toBe(false);
    expect(issues(v1)).toEqual([{ path: '/spec', message: `must be "${VIEW_SPEC}"` }]);
  });
});

describe('viewNameIssues', () => {
  const names = {
    collections: ['mail_accounts', 'mail_messages', 'mail_drafts'],
    actions: ['sync', 'setFlags', 'deleteMessages', 'send', 'pay'],
    dependencies: ['crm'],
  };

  it('passes a view that names only its own collections and actions', () => {
    expect(viewNameIssues(fixtures.valid.inbox, names)).toEqual([]);
  });

  it("refuses another extension's collection and an undeclared action; allows a dependency's action", () => {
    const v = view.document(
      view.list({
        collection: 'invoices',
        rowActions: [{ action: 'archive' }, { action: 'crm.link' }, { action: 'billing.pay' }],
      }),
    );
    expect(viewNameIssues(v, names).map((i) => i.path)).toEqual([
      '/collection',
      '/rowActions/0/action',
      '/rowActions/2/action',
    ]);
  });

  it("reads an action's input as values: a key named action or collection is not a reference", () => {
    const v = view.document(
      view.list({
        collection: 'mail_messages',
        rowActions: [{ action: 'pay', input: { action: 'refund', collection: 'x' } }],
      }),
    );
    expect(viewNameIssues(v, names)).toEqual([]);
  });

  it('a $selected names an earlier pane of an enclosing split; pane ids are unique', () => {
    const v = view.document(
      view.split({
        // An input is values, but a reference in it is still checked.
        actions: [{ action: 'sync', input: { a: $.selected('second'), b: $.selected('nowhere') } }],
        panes: [
          view.list({
            id: 'first',
            collection: 'mail_messages',
            filter: [$.where('a', 'eq', $.selected('second'))],
          }),
          view.list({
            id: 'second',
            collection: 'mail_messages',
            filter: [$.where('a', 'eq', $.selected('first'))],
          }),
          view.detail({ id: 'first', collection: 'mail_messages', record: $.selected('nowhere') }),
        ],
      }),
    );
    expect(viewNameIssues(v, names).map((i) => i.path)).toEqual([
      '/panes/0/filter/0/value/$selected',
      '/panes/2/id',
      '/panes/2/record/$selected',
      '/actions/0/input/b/$selected',
    ]);
  });

  it('navigate and open name a view of the extension; a message key must be shipped', () => {
    const v = view.document(
      view.list({
        collection: 'mail_messages',
        title: 'mail.inbox',
        open: 'mail.thread',
        rowActions: [
          { navigate: 'mail.nowhere', label: 'mail.typo' },
          { action: 'send', label: 'Send' },
        ],
      }),
    );
    const found = viewNameIssues(v, {
      ...names,
      views: ['mail.thread'],
      messageKeys: ['mail.inbox'],
    });
    expect(found.map((i) => i.path)).toEqual(['/rowActions/0/navigate', '/rowActions/0/label']);
  });

  it('reports a field the bound collection does not declare, and only with fields given', () => {
    const v = {
      type: 'split',
      panes: [
        {
          type: 'list',
          collection: 'mail_messages',
          fields: [
            'subject',
            { field: 'sujbect', label: 'Subject' },
            { field: 'subject', fallback: 'sbj' },
          ],
          filter: [{ field: 'read', op: 'eq', value: false }],
          sort: ['-created_at', 'sent'],
          rowActions: [{ action: 'send', label: 'Send', input: { subject: 'x' } }],
        },
        { type: 'board', collection: 'mail_messages', groupBy: 'folder', card: ['subject'] },
        { type: 'stat', source: { collection: 'mail_messages', aggregate: 'sum', field: 'size' } },
        {
          type: 'detail',
          collection: 'mail_messages',
          record: { $param: 'id' },
          onOpen: { action: 'send', when: [{ field: 'unread', op: 'eq', value: true }] },
        },
      ],
    };
    const fields = new Map([['mail_messages', ['id', 'created_at', 'subject', 'folder']]]);
    expect(viewNameIssues(v, { ...names, fields }).map((i) => i.path)).toEqual([
      '/panes/0/fields/1/field',
      '/panes/0/fields/2/fallback',
      '/panes/0/filter/0/field',
      '/panes/0/sort/1',
      '/panes/2/source/field',
      '/panes/3/onOpen/when/0/field',
    ]);
    expect(viewNameIssues(v, names)).toEqual([]);
  });
});

describe('report', () => {
  const report = {
    spec: VIEW_SPEC,
    type: 'report',
    action: 'trialBalance',
    prompt: ['as_of'],
    columns: [
      { field: 'type', collection: 'accounts' },
      { field: 'balance', format: 'money' },
    ],
    groupBy: 'type',
    summary: [{ field: 'net', format: 'money' }],
  };

  it('groups by one of its columns, and a column names a field its collection has', () => {
    expect(validateView(report)).toEqual({ ok: true, view: report } as never);
    expect(validateView({ ...report, groupBy: 'code' })).toEqual({
      ok: false,
      issues: [{ path: '/groupBy', message: 'is not one of the columns' }],
    });
    const names = {
      collections: ['accounts'],
      actions: ['trialBalance'],
      fields: new Map([['accounts', ['code']]]),
    };
    expect(viewNameIssues(report, names).map((i) => i.path)).toEqual(['/columns/0/field']);
  });

  it('reads `{ rows, totals? }` only, in the order it came', () => {
    expect(readReport({ rows: [] })).toEqual({ rows: [], totals: {} });
    for (const bad of [null, [], { data: [] }, { rows: [1] }, { rows: [], totals: 1 }]) {
      expect(readReport(bad)).toBeNull();
    }
    const [a, b, c] = [{ t: 'x' }, { t: 'x' }, { t: 'y' }];
    expect(reportGroups([a, b, c], 't')).toEqual([
      { value: 'x', rows: [a, b] },
      { value: 'y', rows: [c] },
    ]);
    expect(reportGroups([], 't')).toEqual([]);
  });

  it('writes numbers in the locale and leaves anything else alone', () => {
    expect(reportNumber('1234.5', 'money', 'en')).toBe('1,234.50');
    expect(reportNumber(0.256, 'percent', 'en')).toBe('25.6%');
    expect(reportNumber(1234.5, 'number', 'de')).toBe('1.234,5');
    for (const v of [null, '', 'x', true]) expect(reportNumber(v, 'money', 'en')).toBeNull();
    expect(reportNumber(5, undefined, 'en')).toBeNull();
  });
});

describe('builder', () => {
  it('emits the JSON a hand-written file would hold, and it validates', () => {
    const built = view.document(
      view.split({
        panes: [
          view.list({ id: 'account', collection: 'mail_accounts', fields: ['email'] }),
          view.detail({
            collection: 'mail_messages',
            record: $.selected('account'),
            panels: [
              view.list({
                collection: 'mail_drafts',
                filter: [$.where('owner', 'eq', $.user()), $.where('sent_at', 'null')],
              }),
            ],
          }),
        ],
      }),
      'mail.drafts',
    );
    expect(built).toEqual({
      type: 'split',
      spec: VIEW_SPEC,
      id: 'mail.drafts',
      panes: [
        { type: 'list', id: 'account', collection: 'mail_accounts', fields: ['email'] },
        {
          type: 'detail',
          collection: 'mail_messages',
          record: { $selected: 'account' },
          panels: [
            {
              type: 'list',
              collection: 'mail_drafts',
              filter: [
                { field: 'owner', op: 'eq', value: { $user: 'id' } },
                { field: 'sent_at', op: 'null' },
              ],
            },
          ],
        },
      ],
    });
    expect(issues(built)).toEqual([]);
  });

  it('drops undefined keys, as a file would not hold them', () => {
    const sorted = false;
    const built = view.document(
      view.list({ collection: 'a', sort: sorted ? 'name' : undefined, rowActions: undefined }),
    );
    expect(Object.keys(built)).toEqual(['type', 'collection', 'spec']);
    expect(issues(built)).toEqual([]);
  });
});

describe('pick and facets (DR-45)', () => {
  const button = (extra: Record<string, unknown>) => ({
    spec: VIEW_SPEC,
    type: 'list',
    collection: 'deals',
    rowActions: [{ action: 'assign', ...extra }],
  });
  const names = {
    collections: ['deals', 'people'],
    actions: ['assign'],
    fields: new Map([['deals', ['id', 'stage', 'won', 'notes']]]),
    facetFields: new Map([['deals', ['stage', 'won']]]),
  };

  it('a button `pick` must be an input it asks for (`prompt`) and does not set (`input`)', () => {
    expect(issues(button({ prompt: ['owner'], pick: { owner: 'people' } }))).toEqual([]);
    expect(paths(button({ pick: { owner: 'people' } }))).toEqual(['/rowActions/0/pick/owner']);
    expect(
      paths(button({ prompt: ['owner'], input: { owner: 'x' }, pick: { owner: 'people' } })),
    ).toContain('/rowActions/0/pick/owner');
  });

  it('an action form `pick` is accepted; a collection form takes none', () => {
    expect(
      issues({ spec: VIEW_SPEC, type: 'form', action: 'assign', pick: { owner: 'people' } }),
    ).toEqual([]);
    expect(
      paths({ spec: VIEW_SPEC, type: 'form', collection: 'deals', pick: { owner: 'people' } }),
    ).toEqual(['/pick']);
  });

  it('a `pick` collection must be one the extension owns', () => {
    const v = button({ prompt: ['owner'], pick: { owner: 'contacts' } });
    expect(viewNameIssues(v, names).map((i) => i.path)).toEqual(['/rowActions/0/pick/owner']);
    expect(viewNameIssues(button({ prompt: ['owner'], pick: { owner: 'people' } }), names)).toEqual(
      [],
    );
    // The input name is the caller's: a key named `action` or `collection` is no reference.
    const odd = { spec: VIEW_SPEC, type: 'form', action: 'assign', pick: { action: 'people' } };
    expect(viewNameIssues(odd, names)).toEqual([]);
  });

  it('`among` narrows a `pick`, `suggest` and `remote` name their own collection (view/2)', () => {
    const known = {
      ...names,
      fields: new Map([...names.fields, ['people', ['id', 'email', 'team']]]),
    };
    const at = (v: unknown) => [...paths(v), ...viewNameIssues(v, known).map((i) => i.path)];
    const among = (field: string) => ({
      owner: [{ field, op: 'eq', value: { $record: 'stage' } }],
    });
    const pick = { prompt: ['owner'], pick: { owner: 'people' } };
    expect(at(button({ ...pick, among: among('team') }))).toEqual([]);
    expect(at(button({ ...pick, among: among('ghost') }))).toEqual([
      '/rowActions/0/among/owner/0/field',
    ]);
    expect(at(button({ among: among('team') }))).toEqual(['/rowActions/0/among/owner']);
    expect(
      at(button({ ...pick, among: { owner: [...among('team').owner, ...among('team').owner] } })),
    ).toEqual(['/rowActions/0/among/owner/filter/1']);
    const field = (extra: Record<string, unknown>) => ({
      spec: VIEW_SPEC,
      type: 'form',
      collection: 'deals',
      fields: [{ field: 'notes', ...extra }],
    });
    const trusted = (f: string) => ({
      trusted: { collection: 'people', filter: [{ field: f, op: 'eq', value: true }] },
    });
    expect(
      at(field({ suggest: { collection: 'people', value: 'email' }, remote: trusted('team') })),
    ).toEqual([]);
    expect(at(field({ suggest: { collection: 'people', value: 'ghost' } }))).toEqual([
      '/fields/0/suggest/value',
    ]);
    expect(at(field({ suggest: { collection: 'others', value: 'email' } }))).toEqual([
      '/fields/0/suggest/collection',
    ]);
    expect(at(field({ remote: trusted('ghost') }))).toEqual([
      '/fields/0/remote/trusted/filter/0/field',
    ]);
  });

  it('a star is a record of its own collection; a chat begins in an earlier pane (ADR 0109)', () => {
    const own = {
      collections: ['drive_favorites', 'assistant_conversations', 'assistant_messages'],
      actions: ['addVersion', 'ask'],
      fields: new Map([
        ['drive_favorites', ['file_id']],
        ['assistant_conversations', ['title', 'updated_at']],
        ['assistant_messages', ['conversation_id', 'content', 'role', 'status', 'error']],
      ]),
    };
    const files = fixtures.valid['stored files with a star and an action'];
    const split = fixtures.valid['a conversation begun from its list'] as { panes: unknown[] };
    const at = (v: unknown, n: typeof own & { dependencyCollections?: string[] }) =>
      viewNameIssues(v, n).map((i) => i.path);
    expect(at(files, own)).toEqual([]);
    expect(at(split, own)).toEqual([]);
    expect(
      at(files, {
        ...own,
        collections: [],
        dependencyCollections: ['drive_favorites'],
      }),
    ).toEqual(['/mark/collection']);
    expect(
      at(files, { ...own, fields: new Map([...own.fields, ['drive_favorites', ['file']]]) }),
    ).toEqual(['/mark/field']);
    const alone = { spec: VIEW_SPEC, ...(split.panes[1] as object) };
    expect(at(alone, own)).toContain('/send/starts/pane');
    const wrong = new Map([...own.fields, ['assistant_messages', ['conversation_id', 'content']]]);
    expect(at(split, { ...own, fields: wrong })).toEqual([
      '/panes/1/error',
      '/panes/1/mine/0/field',
      '/panes/1/busyWhen/0/field',
    ]);
  });

  it('a dependency collection is moved by an action, never patched', () => {
    const board = (move: unknown) => ({
      spec: VIEW_SPEC,
      type: 'board',
      collection: 'employees',
      groupBy: 'team',
      move,
    });
    const deps = { ...names, dependencyCollections: ['employees'] };
    expect(viewNameIssues(board({ action: 'assign' }), deps)).toEqual([]);
    expect(viewNameIssues(board('patch'), deps).map((i) => i.path)).toEqual(['/move']);
    expect(viewNameIssues(board('patch'), names).map((i) => i.path)).toEqual(['/collection']);
  });

  it('a `pick` input must be a string property of its action input', () => {
    const inputs = new Map<string, unknown>([
      [
        'assign',
        {
          properties: {
            owner: { type: 'string' },
            maybe: { type: ['string', 'null'] },
            n: { type: 'integer' },
            kind: { type: 'string', enum: ['a'] },
            many: { type: 'array', items: { type: 'string' } },
          },
        },
      ],
    ]);
    const v = (pick: Record<string, string>) => button({ prompt: Object.keys(pick), pick });
    expect(pickIssues(v({ owner: 'people', maybe: 'people' }), inputs)).toEqual([]);
    expect(
      pickIssues(v({ n: 'people', kind: 'people', many: 'people', ghost: 'people' }), inputs).map(
        (i) => i.path,
      ),
    ).toEqual([
      '/rowActions/0/pick/n',
      '/rowActions/0/pick/kind',
      '/rowActions/0/pick/many',
      '/rowActions/0/pick/ghost',
    ]);
    // An action with no known schema (a dependency's) is not checked.
    expect(pickIssues(v({ n: 'people' }), new Map())).toEqual([]);
  });

  const facets = (extra: Record<string, unknown>) => ({
    spec: VIEW_SPEC,
    type: 'list',
    collection: 'deals',
    ...extra,
  });

  it('a facet on a field the view `filter` constrains is refused', () => {
    expect(issues(facets({ facets: ['stage'] }))).toEqual([]);
    expect(
      paths(
        facets({ facets: ['stage', 'won'], filter: [{ field: 'won', op: 'eq', value: true }] }),
      ),
    ).toEqual(['/facets/1']);
  });

  it('a filter may ask about a related record; a condition on a row may not (ADR 0085)', () => {
    const city = { field: 'owner.city', op: 'eq', value: 'Cluj' };
    expect(issues(facets({ filter: [city, { any: [city] }] }))).toEqual([]);
    expect(paths(facets({ emphasisWhen: [city] }))).toEqual(['/emphasisWhen/0/field']);
    for (const field of ['owner.city.name', 'owner.', '.city', 'Owner.city']) {
      expect(paths(facets({ filter: [{ ...city, field }] }))).toEqual(['/filter/0/field']);
    }
    // The relation must be a field of the list's collection.
    const known = { ...names, fields: new Map([['deals', ['id', 'owner']]]) };
    const twice = [city, { any: [{ ...city, field: 'buyer.city' }] }];
    expect(viewNameIssues(facets({ filter: twice }), known).map((i) => i.path)).toEqual([
      '/filter/1/any/0/field',
    ]);
    expect(toFilter([city] as never, {})).toEqual({ 'owner.city': { eq: 'Cluj' } });
  });

  it('a facet must be a field of the collection with choices, or a boolean', () => {
    expect(viewNameIssues(facets({ facets: ['stage', 'won'] }), names)).toEqual([]);
    expect(
      viewNameIssues(facets({ facets: ['notes', 'ghost'] }), names).map((i) => [i.path, i.message]),
    ).toEqual([
      ['/facets/1', 'field "ghost" is not a field of "deals"'],
      [
        '/facets/0',
        'field "notes" is neither a boolean nor a single-value field with declared choices',
      ],
    ]);
  });

  it('a facet field listed twice is refused', () => {
    expect(paths(facets({ facets: ['stage', 'won', 'stage'] }))).toEqual(['/facets/2']);
  });

  it("facetOptions reads the engine's enum declaration (`options.values`)", () => {
    // The shape every extension collection file and Studio's field editor write.
    expect(
      facetOptions({ name: 'status', type: 'enum', options: { values: ['draft', 'sent'] } }),
    ).toEqual([
      { value: 'draft', label: 'draft' },
      { value: 'sent', label: 'sent' },
    ]);
  });

  it('names a field and its choices in the language asked for, else as their author did', () => {
    const f = {
      name: 'state',
      type: 'enum',
      label: 'State',
      options: { values: ['new', { value: 'won', label: 'Won' }] },
      translations: { ro: { label: 'Stare', values: { new: 'Nou' } } },
    };
    expect(fieldLabel(f, 'ro-RO')).toBe('Stare');
    expect(fieldLabel(f, 'de')).toBe('State');
    expect(fieldLabel({ name: 'x', type: 'text' }, 'ro')).toBe('x');
    expect(fieldChoices(f, 'ro')).toEqual([
      { value: 'new', label: 'Nou' },
      { value: 'won', label: 'Won' },
    ]);
    expect(facetOptions(f).map((o) => o.label)).toEqual(['new', 'Won']);
  });

  it('facetOptions keeps a choice typed; a multi-value select offers none', () => {
    expect(
      facetOptions({
        name: 'n',
        type: 'select',
        options: { choices: [1, { value: 2, label: 'Two' }, true] },
      }),
    ).toEqual([
      { value: 1, label: '1' },
      { value: 2, label: 'Two' },
      { value: true, label: 'true' },
    ]);
    expect(
      facetOptions({ name: 'm', type: 'select', options: { multiple: true, choices: ['a'] } }),
    ).toEqual([]);
  });

  it('facetOptions: choices, or true and false for a boolean; withFacets keeps the view filter', () => {
    expect(
      facetOptions({
        name: 's',
        type: 'select',
        options: { choices: ['a', { value: 'b', label: 'B' }] },
      }),
    ).toEqual([
      { value: 'a', label: 'a' },
      { value: 'b', label: 'B' },
    ]);
    expect(facetOptions({ name: 'w', type: 'boolean' }).map((o) => o.value)).toEqual([true, false]);
    expect(facetOptions({ name: 't', type: 'text' })).toEqual([]);
    const own = [{ field: 'a', op: 'eq', value: 1 }] as never;
    expect(withFacets(own, { b: 'x', w: false, gone: undefined })).toEqual([
      { field: 'a', op: 'eq', value: 1 },
      { field: 'b', op: 'eq', value: 'x' },
      { field: 'w', op: 'eq', value: false },
    ]);
    expect(withFacets(own, { a: 'x' })).toBe(own);
  });

  it('filterValues: the `eq` conditions of a list, references filled in, the rest left out', () => {
    const conds = [
      { field: 'project', op: 'eq', value: { $record: 'id' } },
      { field: 'open', op: 'eq', value: false },
      { field: 'pane', op: 'eq', value: { $selected: 'left' } },
      { field: 'kind', op: 'neq', value: 'x' },
      { field: 'parent', op: 'null' },
      { any: [{ field: 'a', op: 'eq', value: 1 }] },
      { field: 'customer.city', op: 'eq', value: 'Cluj' },
    ] as never;
    expect(filterValues(conds, { record: { id: 'p1' } })).toEqual({ project: 'p1', open: false });
    expect(filterValues(undefined, {})).toEqual({});
  });
});
