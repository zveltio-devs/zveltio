// What every `view/2` renderer shares (ADR 0042 decision 8): references, the
// data API filter, `when`, the generated defaults, the fallback, action results.
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  $,
  actionPath,
  type ChatView,
  chatInput,
  chatOrder,
  chatStarted,
  chatStarts,
  defaultView,
  fallbackFor,
  isBound,
  promptAnswers,
  promptStart,
  isEditable,
  matches,
  fileIds,
  readActionResult,
  recordLabel,
  resolveFiles,
  resolveInput,
  resolveValue,
  toFilter,
  toSort,
  type View,
  validateView,
  withFacets,
  viewNameIssues,
} from '../view/index.js';

const scope = {
  record: { id: 'r1', status: 'open', total: 5 },
  selected: { folders: 'f9' },
  selection: [{ id: 'a' }, { id: 'b' }],
  params: { id: 'p1' },
  user: 'u1',
  today: '2026-11-12',
};

describe('references', () => {
  it('fills every reference from the scope', () => {
    expect(
      resolveInput(
        {
          rec: $.record('id'),
          sel: $.selected('folders'),
          ids: $.selection('id'),
          p: $.param('id'),
          me: $.user(),
          d: $.today(),
          lit: 3,
        },
        scope,
      ),
    ).toEqual({
      rec: 'r1',
      sel: 'f9',
      ids: ['a', 'b'],
      p: 'p1',
      me: 'u1',
      d: '2026-11-12',
      lit: 3,
    });
  });

  it('is unresolved while a pane has no selection', () => {
    expect(resolveInput({ x: $.selected('other') }, scope)).toBeNull();
    expect(toFilter([$.where('folder_id', 'eq', $.selected('other'))], scope)).toBeNull();
  });
});

describe('a name an object inherits', () => {
  // A Name may be `constructor`; `{}.constructor` is `Object`, so a record
  // without that field read as bound and a `notnull` on it held.
  const empty = { record: {}, params: {}, selected: {}, selection: [{}] };
  for (const name of ['constructor', 'toString', 'hasOwnProperty']) {
    it(`reads \`${name}\` as missing on a record that lacks it`, () => {
      expect(resolveValue({ $record: name }, empty)).toBeUndefined();
      expect(resolveValue({ $param: name }, empty)).toBeUndefined();
      expect(resolveValue({ $selected: name }, empty)).toBeUndefined();
      expect(resolveValue({ $selection: name }, empty)).toEqual([undefined]);
      expect(isBound({ action: 'a', input: { x: { $record: name } } }, empty)).toBe(false);
      expect(resolveInput({ x: { $record: name } }, empty)).toBeNull();
      expect(matches([{ field: name, op: 'not_null' }], {}, empty)).toBe(false);
      expect(matches([{ field: name, op: 'null' }], {}, empty)).toBe(true);
    });
  }
  it('still reads an own field named `constructor`', () => {
    const s = { record: { constructor: 'c1' } };
    expect(resolveValue({ $record: 'constructor' }, s)).toBe('c1');
    expect(matches([{ field: 'constructor', op: 'eq', value: 'c1' }], s.record, s)).toBe(true);
  });
});

describe('a button whose reference has no value yet', () => {
  const none = { ...scope, selected: {} };
  it('is not bound while the pane it names has no selection, and is once it has', () => {
    const b = { action: 'dismissScan', input: { scan_id: $.selected('folders') } };
    expect(isBound(b, none)).toBe(false);
    expect(isBound(b, scope)).toBe(true);
    expect(isBound({ navigate: 'folder', params: { id: $.selected('folders') } }, none)).toBe(
      false,
    );
    expect(isBound({ action: 'a', files: { read: $.selected('folders') } }, none)).toBe(false);
  });
  it('counts no prompt, no literal, and no save button', () => {
    expect(isBound({ action: 'scan', prompt: ['collection'] }, none)).toBe(true);
    expect(isBound({ action: 'a', input: { n: 1 } }, {})).toBe(true);
    expect(isBound({ save: true }, {})).toBe(true);
  });
});

describe('files a button hands its action ($files, ADR 0032)', () => {
  const file = (id: string) => ({ id, name: `${id}.pdf`, size: 1, type: 'application/pdf' });
  it("reads ids from an id, a file field's value, or a list of them", () => {
    expect(fileIds('f1')).toEqual(['f1']);
    expect(fileIds(file('f1'))).toEqual(['f1']);
    expect(fileIds([file('f1'), 'f2', file('f1'), { name: 'no id' }, null])).toEqual(['f1', 'f2']);
    expect(fileIds(null)).toEqual([]);
  });

  it('resolves read and write; hands nothing for an empty read; waits on an unresolved one', () => {
    const s = { record: { a: [file('f1')], none: [], filename: 'x.pdf', size: '2048' } };
    expect(resolveFiles({ read: $.record('a') }, s)).toEqual({ read: ['f1'] });
    expect(resolveFiles({ read: $.record('none') }, s)).toBeUndefined();
    expect(resolveFiles(undefined, s)).toBeUndefined();
    expect(
      resolveFiles({ write: { name: $.record('filename'), maxBytes: $.record('size') } }, s),
    ).toEqual({ write: { name: 'x.pdf', maxBytes: 2048 } });
    expect(resolveFiles({ read: $.selected('nope') }, s)).toBeNull();
  });
});

describe('toFilter', () => {
  it('a reference to an empty field reads nothing: the data API compares nothing with null', () => {
    const conds = [$.where('parent', 'eq', $.record('parent'))];
    expect(toFilter(conds, { record: { parent: null } })).toBeNull();
    expect(toFilter(conds, { record: { parent: 0 } })).toEqual({ parent: { eq: 0 } });
  });

  it('builds the data API JSON filter, several operators on one field', () => {
    expect(
      toFilter(
        [
          $.where('total', 'gt', 1),
          $.where('total', 'lt', 9),
          $.where('owner', 'eq', $.user()),
          $.where('deleted_at', 'null'),
        ],
        scope,
      ),
    ).toEqual({ total: { gt: 1, lt: 9 }, owner: { eq: 'u1' }, deleted_at: { null: true } });
  });

  it('an `any` is an `_or`, and several stand in an `_and` (ADR 0085)', () => {
    const open = $.any($.where('status', 'eq', 'open'), $.where('status', 'eq', 'late'));
    const own = $.any($.where('owner', 'eq', $.user()), $.where('owner', 'null'));
    const status = { _or: [{ status: { eq: 'open' } }, { status: { eq: 'late' } }] };
    const owner = { _or: [{ owner: { eq: 'u1' } }, { owner: { null: true } }] };
    expect(toFilter([$.where('total', 'gt', 1), open], scope)).toEqual({
      total: { gt: 1 },
      ...status,
    });
    expect(toFilter([open, own], scope)).toEqual({ _and: [status, owner] });
    // One branch with no value yet: the list waits, it does not drop the branch.
    const waits = $.any($.where('a', 'eq', 1), $.where('b', 'eq', $.selected('none')));
    expect(toFilter([waits], scope)).toBeNull();
    // A facet narrows beside it.
    expect(toFilter(withFacets([open], { status: 'open' }), scope)).toEqual({
      status: { eq: 'open' },
      ...status,
    });
  });
});

describe('cross-key checks', () => {
  const doc = (v: object) => ({ spec: 'zveltio.view/2', type: 'list', collection: 'a', ...v });

  it('takes `any`, not an empty or a nested one, and checks the fields in it', () => {
    const any = $.any($.where('s', 'eq', 1), $.where('s', 'eq', 2));
    expect(validateView(doc({ filter: [any, any], emphasisWhen: [any] })).ok).toBe(true);
    expect(validateView(doc({ filter: [{ any: [] }] })).ok).toBe(false);
    expect(validateView(doc({ filter: [{ any: [any] }] })).ok).toBe(false);
    expect(validateView(doc({ filter: [{ ...any, field: 's' }] })).ok).toBe(false);
    const issues = viewNameIssues(doc({ filter: [$.any($.where('nope', 'null'))] }), {
      collections: ['a'],
      actions: [],
      dependencies: [],
      fields: new Map([['a', ['s']]]),
    });
    expect(issues.map((i) => i.path)).toEqual(['/filter/0/any/0/field']);
  });

  it('refuses the same field and operator twice in one condition list', () => {
    const r = validateView(doc({ filter: [$.where('total', 'gt', 1), $.where('total', 'gt', 5)] }));
    expect(r.ok ? [] : r.issues.map((i) => i.path)).toEqual(['/filter/1']);
    // Two operators on one field are one data API filter: allowed.
    expect(
      validateView(doc({ filter: [$.where('total', 'gt', 1), $.where('total', 'lt', 9)] })).ok,
    ).toBe(true);
    expect(() => toFilter([$.where('a', 'eq', 1), $.where('a', 'eq', 2)], scope)).toThrow();
  });

  it('refuses a prompt that names an input the button binds', () => {
    const r = validateView(
      doc({
        rowActions: [{ action: 'pay', input: { id: $.record('id') }, prompt: ['id', 'note'] }],
      }),
    );
    expect(r.ok ? [] : r.issues.map((i) => i.path)).toEqual(['/rowActions/0/prompt/0']);
  });

  it('refuses a `prefill` of an input the button does not ask for', () => {
    const r = validateView(
      doc({
        rowActions: [
          { action: 'edit', prompt: ['title'], prefill: { title: $.record('title'), id: 'x' } },
        ],
      }),
    );
    expect(r.ok ? [] : r.issues.map((i) => i.path)).toEqual(['/rowActions/0/prefill/id']);
  });

  it('a prompt starts from what is stored; what the user emptied is sent as null', () => {
    const prefill = { title: $.record('title'), notes: $.record('notes'), gone: $.record('gone') };
    const start = promptStart(prefill, { record: { title: 'A', notes: null } }, []);
    expect(start).toEqual({ title: 'A' });
    // The data API answers a day with a time; an input of format `date` takes the day.
    const at = { record: { on: '2026-12-20T00:00:00.000Z' } };
    const on = { on: $.record('on') };
    expect(promptStart(on, at, [{ name: 'on', type: 'date' }])).toEqual({ on: '2026-12-20' });
    expect(promptStart(on, at, [{ name: 'on', type: 'datetime' }])).toEqual(at.record);
    expect(isBound({ action: 'edit', prompt: ['gone'], prefill }, {})).toBe(true);
    expect(promptAnswers(start, { notes: 'n' })).toEqual({ title: null, notes: 'n' });
    expect(promptAnswers(start, { title: 'A' })).toEqual({ title: 'A' });
  });

  it('refuses a file prompt whose input the button binds', () => {
    const button = (input: Record<string, unknown>) =>
      doc({ rowActions: [{ action: 'load', input, files: { prompt: { input: 'file' } } }] });
    const r = validateView(button({ file: $.record('id') }));
    expect(r.ok ? [] : r.issues.map((i) => i.path)).toEqual(['/rowActions/0/files/prompt/input']);
    expect(validateView(button({ id: $.record('id') })).ok).toBe(true);
  });
});

describe('matches', () => {
  it('checks a row against conditions', () => {
    const row = { status: 'open', total: 5, owner: 'u1', note: null };
    expect(matches(undefined, row, scope)).toBe(true);
    expect(matches([$.where('status', 'eq', 'open'), $.where('total', 'gte', 5)], row, scope)).toBe(
      true,
    );
    expect(matches([$.where('status', 'in', ['done', 'void'])], row, scope)).toBe(false);
    expect(matches([$.where('owner', 'neq', $.user())], row, scope)).toBe(false);
    expect(matches([$.where('note', 'null')], row, scope)).toBe(true);
    expect(matches([$.where('status', 'ilike', 'OP')], row, scope)).toBe(true);
    const either = $.any($.where('status', 'eq', 'void'), $.where('total', 'gt', 4));
    expect(matches([either], row, scope)).toBe(true);
    expect(matches([either, $.where('owner', 'null')], row, scope)).toBe(false);
    expect(matches([either], { ...row, total: 1 }, scope)).toBe(false);
    // An unresolved reference never holds.
    expect(matches([$.where('status', 'eq', $.selected('none'))], row, scope)).toBe(false);
  });
});

describe('a chat', () => {
  const chat: ChatView = {
    type: 'chat',
    collection: 'messages',
    filter: [{ field: 'thread', op: 'eq', value: { $selected: 'thread' } }],
    text: 'body',
    mine: [{ field: 'role', op: 'eq', value: 'user' }],
    send: {
      action: 'ask',
      text: 'words',
      input: { thread: { $selected: 'thread' }, tone: 'kind' },
      starts: { pane: 'thread', field: 'id' },
    },
  };
  const chosen = { selected: { thread: 't1' } };

  it('reads oldest first, a question before the answer of its own instant', () => {
    const at = '2027-01-01T10:00:00Z';
    const rows = [
      { id: '3', role: 'user', created_at: '2027-01-01T11:00:00Z' },
      { id: '2', role: 'assistant', created_at: at },
      { id: '1', role: 'user', created_at: at },
    ];
    expect(chatOrder(chat, rows, {}).map((r) => r.id)).toEqual(['1', '2', '3']);
    expect(rows[0]?.id).toBe('3');
  });

  it('continues the chosen conversation, or begins one and names it', () => {
    expect(chatStarts(chat, chosen)).toBe(false);
    expect(chatInput(chat, 'hi', chosen)).toEqual({ thread: 't1', tone: 'kind', words: 'hi' });
    expect(chatStarts(chat, {})).toBe(true);
    expect(chatInput(chat, 'hi', {})).toEqual({ tone: 'kind', words: 'hi' });
    expect(chatStarted(chat, { id: 7 })).toBe('7');
    expect(chatStarted(chat, {})).toBeNull();
  });

  it('with no `starts`, a reference with no value sends nothing', () => {
    const { starts: _, ...send } = chat.send;
    expect(chatInput({ ...chat, send }, 'hi', {})).toBeNull();
  });
});

describe('generated defaults', () => {
  const fields = [
    { name: 'id', type: 'uuid', is_system: true },
    { name: 'title', type: 'text' },
    { name: 'score', type: 'computed' },
    { name: 'locked', type: 'text', readonly: true },
    ...Array.from({ length: 9 }, (_, i) => ({ name: `f${i}`, type: 'text' })),
  ];
  it('drops system fields; a list stops at eight; a form drops computed and read-only ones', () => {
    const list = defaultView('list', 'notes', fields) as Extract<View, { type: 'list' }>;
    expect(list.fields).toEqual(['title', 'score', 'locked', 'f0', 'f1', 'f2', 'f3', 'f4']);
    const form = defaultView('form', 'notes', fields) as { fields: string[] };
    expect(form.fields).not.toContain('locked');
    expect(form.fields).not.toContain('score');
    expect(form.fields).toHaveLength(10);
    expect(defaultView('detail', 'notes', fields)).toMatchObject({ record: { $param: 'id' } });
  });

  it('never makes a system, computed or read-only field writable', () => {
    expect(isEditable({ name: 'title', type: 'text' })).toBe(true);
    expect(isEditable({ name: 'id', type: 'uuid', is_system: true })).toBe(false);
    expect(isEditable({ name: 'score', type: 'computed' })).toBe(false);
    expect(isEditable({ name: 'locked', type: 'text', readonly: true })).toBe(false);
  });

  it('falls back to the view’s own fallback, then to the list of its collection', () => {
    const drawn = new Set(['list', 'form']);
    const board: View = { type: 'board', collection: 'tasks', groupBy: 'status' };
    expect(fallbackFor(board, drawn)).toEqual({ type: 'list', collection: 'tasks' });
    const withOwn: View = { ...board, fallback: { type: 'form', collection: 'tasks' } };
    expect(fallbackFor(withOwn, drawn)).toEqual({ type: 'form', collection: 'tasks' });
    expect(fallbackFor({ type: 'tabs', items: [] }, drawn)).toBeNull();
  });
});

describe('actions', () => {
  it('names its own extension’s action or a dependency’s', () => {
    expect(actionPath('billing', 'pay')).toBe('/ext/billing/actions/pay');
    expect(actionPath('billing', 'mail.send')).toBe('/ext/mail/actions/send');
    // A dependency with a scoped name keeps its `/`, as its routes are mounted.
    expect(actionPath('x', 'finance/quotes.approve')).toBe('/ext/finance/quotes/actions/approve');
  });

  it('refuses a name that would leave the action route', () => {
    for (const [ext, action] of [
      ['billing', '..'],
      ['billing', '../admin.x'],
      ['billing', 'a/../b.pay'],
      ['..', 'pay'],
      ['billing', 'pay/../../x'],
      ['billing', 'mail.'],
    ]) {
      expect(() => actionPath(ext, action)).toThrow();
    }
  });

  it('reads a result as navigation, view, file, reveal, redirect or values', () => {
    expect(readActionResult({ view: 'mail.compose', params: { draft_id: 'd' } })).toEqual({
      kind: 'navigate',
      view: 'mail.compose',
      params: { draft_id: 'd' },
    });
    expect(readActionResult({ view: { type: 'list', collection: 'x' } }).kind).toBe('view');
    expect(readActionResult({ file: 'f1' })).toEqual({ kind: 'file', file: 'f1' });
    expect(readActionResult({ reveal: 'k' })).toEqual({ kind: 'reveal', value: 'k' });
    expect(readActionResult({ redirect: 'https://a.example/x' })).toEqual({
      kind: 'redirect',
      url: 'https://a.example/x',
    });
    // Only https: anything else is invalid, never a navigation.
    expect(readActionResult({ redirect: 'javascript:alert(1)' }).kind).toBe('invalid');
    expect(readActionResult({ total: 3 })).toEqual({ kind: 'values', values: { total: 3 } });
    expect(readActionResult(null)).toEqual({ kind: 'values', values: null });
    // A tagged object that is none of the closed forms is not values: no guessing.
    const bad = readActionResult({ view: 'mail.compose', extra: 1 });
    expect(bad.kind).toBe('invalid');
  });

  // The shared corpus: the engine's test runs the same results through the
  // published JSON Schema.
  const corpus = JSON.parse(
    readFileSync(join(import.meta.dir, '../../src/tests/fixtures/view-2.json'), 'utf8'),
  ).actionResults as { valid: Record<string, unknown>; invalid: Record<string, unknown> };
  for (const [name, r] of Object.entries(corpus.valid)) {
    it(`reads: ${name}`, () => expect(readActionResult(r).kind).not.toBe('invalid'));
  }
  for (const [name, r] of Object.entries(corpus.invalid)) {
    it(`refuses: ${name}`, () => expect(readActionResult(r).kind).toBe('invalid'));
  }

  it('sorts by the first field, `-` descending', () => {
    expect(toSort('-issued_on')).toEqual({ sort: 'issued_on', order: 'desc' });
    expect(toSort(['name', '-x'])).toEqual({ sort: 'name', order: 'asc' });
    expect(toSort(undefined)).toBeNull();
  });
});

describe('recordLabel', () => {
  const system = {
    id: '14615f72-7664-415c-8c48-f6b4530b991a',
    created_at: '2026-12-23T10:32:32Z',
    created_by: 'u1',
    tenant_id: '00000000-0000-0000-0000-000000000001',
  };

  it('is the name, else the code or number, never the tenant or a related id', () => {
    expect(recordLabel({ ...system, status: 'draft', name: 'Flour' })).toBe('Flour');
    const lot = { ...system, item_id: system.tenant_id, lot_type: 'inbound', lot_number: 'IN-1' };
    expect(recordLabel(lot)).toBe('IN-1');
    expect(recordLabel({ ...system, status: 'draft', code: 'F1' })).toBe('F1');
  });

  it('puts the code before the name, where there are both', () => {
    expect(recordLabel({ ...system, code: '401', name: 'Suppliers' })).toBe('401 · Suppliers');
    expect(recordLabel({ ...system, code: 401, title: 'Suppliers' })).toBe('401 · Suppliers');
    expect(recordLabel({ ...system, code: 'EUR', name: 'EUR' })).toBe('EUR');
    expect(recordLabel({ ...system, code: null, name: 'Suppliers' })).toBe('Suppliers');
    expect(recordLabel({ ...system, code: 'X1', email: 'a@example.test' })).toBe('a@example.test');
  });

  it('is a person by first and last name, not by e-mail', () => {
    const ana = { ...system, email: 'ana@example.test', first_name: 'Ana', last_name: 'Pop' };
    expect(recordLabel(ana)).toBe('Ana Pop');
    expect(recordLabel({ ...ana, last_name: null })).toBe('Ana');
    expect(recordLabel({ ...ana, full_name: 'Ana M. Pop' })).toBe('Ana M. Pop');
    expect(recordLabel({ ...ana, first_name: '', last_name: null })).toBe('ana@example.test');
  });

  it('falls back to the first own value, then to the start of the id', () => {
    expect(recordLabel({ ...system, item_id: system.id, note: null, unit: 'kg' })).toBe('kg');
    expect(recordLabel({ ...system, item_id: system.id })).toBe('14615f72');
  });
});
