import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handleMessage } from './mcp.js';
import { schemaTools } from './mcp-schema.js';

const tasks = {
  name: 'tasks',
  fields: [{ name: 'title', type: 'text' }],
};
const live = {
  'zveltio-schema.json': JSON.stringify({ format: 3 }),
  'roles.json': JSON.stringify({ roles: [] }),
  'collections/tasks.json': JSON.stringify(tasks),
  'collections/notes.json': JSON.stringify({
    name: 'notes',
    fields: [{ name: 't', type: 'text' }],
  }),
};
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true });
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-schema-'));
  dirs.push(dir);
  const asked: { path: string; files?: Record<string, string> }[] = [];
  const schema = schemaTools(dir, async (path, init) => {
    asked.push({ path, ...(init?.body ? JSON.parse(String(init.body)) : {}) });
    return Response.json(
      path.endsWith('/export')
        ? { files: live }
        : { steps: [{ change: '~', target: 'tasks', action: 'add field done' }] },
    );
  });
  const call = async () => new Response('{}');
  const tool = async (name: string, args: unknown) => {
    const r = (await handleMessage(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
      call,
      schema,
    )) as { result: { content: { text: string }[]; isError: boolean } };
    return { text: r.result.content[0]!.text, isError: r.result.isError };
  };
  return { dir, asked, tool };
}

describe('zveltio mcp --schema', () => {
  test('the two tools are there only with the option', async () => {
    const list = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
    const names = async (schema?: ReturnType<typeof schemaTools>) =>
      (
        (await handleMessage(list, async () => new Response('{}'), schema)) as {
          result: { tools: { name: string }[] };
        }
      ).result.tools.map((t) => t.name);
    expect(await names()).not.toContain('propose_schema');
    const some = schemaTools('x', async () => new Response('{}'));
    expect(await names(some)).toEqual([...(await names()), 'read_schema', 'propose_schema']);
  });

  test("a proposal is the instance's files with the change, planned and never applied", async () => {
    const { dir, asked, tool } = setup();
    expect((await tool('read_schema', {})).text).toBe(
      'collections/notes.json\ncollections/tasks.json\nroles.json\nzveltio-schema.json',
    );
    const done = { ...tasks, fields: [...tasks.fields, { name: 'done', type: 'boolean' }] };
    const files = { 'collections/tasks.json': done, 'collections/notes.json': null };
    const answer = await tool('propose_schema', { files });
    expect(answer).toMatchObject({ isError: false });
    expect(answer.text).toContain('add field done');
    expect(answer.text).toContain(`zveltio schema apply --dir ${dir}`);
    expect(JSON.parse(readFileSync(join(dir, 'collections/tasks.json'), 'utf8'))).toEqual(done);
    expect(existsSync(join(dir, 'collections/notes.json'))).toBe(false);
    expect(asked.map((a) => a.path)).toEqual([
      '/api/admin/schema/export',
      '/api/admin/schema/export',
      '/api/admin/schema/plan',
    ]);
    // The next one starts from what is proposed.
    expect((await tool('read_schema', { files: ['collections/tasks.json'] })).text).toContain(
      'done',
    );
    expect(asked).toHaveLength(3);
  });

  test('what is no schema, or outside the folder, is refused and nothing is written', async () => {
    const { dir, asked, tool } = setup();
    for (const files of [
      { '../x.json': {} },
      { 'collections/../../x.json': {} },
      { 'collections/tasks.json': { name: 'tasks', fields: [{ type: 'text' }] } },
      { 'collections/tasks.json': 'text' },
    ])
      expect((await tool('propose_schema', { files })).isError).toBe(true);
    expect(existsSync(join(dir, 'collections'))).toBe(false);
    expect(asked.some((a) => a.path.endsWith('/plan'))).toBe(false);
  });
});
