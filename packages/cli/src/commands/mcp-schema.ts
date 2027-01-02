import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { validateSchemaFiles } from '@zveltio/sdk/validate';
import { readSchemaDir, type Step } from './schema.js';

/**
 * The schema tools of `zveltio mcp --schema <dir>` (ADR 0027, amended
 * 2027-01-01): an agent reads the schema and proposes a change in files, and a
 * person applies them with `zveltio schema apply`. Nothing here changes the
 * instance. The engine is asked as the person of `zveltio login`, since the
 * schema of an instance is its administrator's to read and no API key's.
 */

type Json = Record<string, unknown>;
/** A request to the engine as the signed-in person. */
type Fetch = (path: string, init?: RequestInit) => Promise<Response>;
export interface SchemaTools {
  tools: Json[];
  run(name: string, args: Json): Promise<string>;
}
/** What the agent reads as the tool's refusal. */
export class SchemaRefusal extends Error {}

const FILE =
  /^(zveltio-schema|roles|collections\/[a-z][a-z0-9_]*|migrations\/[a-zA-Z0-9_-]+)\.json$/;

const TOOLS = [
  {
    name: 'read_schema',
    description:
      'The schema as files: one per collection (collections/<name>.json), roles.json and zveltio-schema.json. Without "files" it answers their names; with it, their content. Read the file of a collection before you propose a change to it.',
    inputSchema: {
      type: 'object',
      properties: { files: { type: 'array', items: { type: 'string' } } },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'propose_schema',
    description:
      'Propose a schema change: the files you add or change, whole, each as an object; null removes one. Answers the steps that would bring the instance to the files, and changes nothing in it: a person reads the steps and applies them. Changes add up until then.',
    inputSchema: {
      type: 'object',
      properties: { files: { type: 'object', additionalProperties: true } },
      required: ['files'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
];

export function schemaTools(dir: string, engine: Fetch): SchemaTools {
  const answerOf = async (res: Response): Promise<Json> => {
    if (!res.ok) throw new SchemaRefusal(`HTTP ${res.status}: ${await res.text()}`);
    return (await res.json()) as Json;
  };
  /** The files in `dir`; the instance's, when it holds none yet. */
  const current = async (): Promise<Record<string, string>> => {
    const files = readSchemaDir(dir);
    if (Object.keys(files).length > 0) return files;
    return (await answerOf(await engine('/api/admin/schema/export'))).files as typeof files;
  };

  async function read(asked: unknown): Promise<string> {
    const files = await current();
    if (asked === undefined) return Object.keys(files).sort().join('\n');
    if (!Array.isArray(asked)) throw new SchemaRefusal('"files" must be a list of file names');
    return asked
      .map((name) => {
        if (!Object.hasOwn(files, name)) throw new SchemaRefusal(`There is no file ${name}`);
        return `${name}\n${files[name]}`;
      })
      .join('\n');
  }

  async function propose(changes: unknown): Promise<string> {
    if (typeof changes !== 'object' || changes === null || Array.isArray(changes))
      throw new SchemaRefusal('"files" must be an object: file name to content');
    const files = { ...(await current()) };
    for (const [name, content] of Object.entries(changes)) {
      if (!FILE.test(name)) throw new SchemaRefusal(`Not a schema file: ${name}`);
      if (content === null) delete files[name];
      else if (typeof content === 'object') files[name] = `${JSON.stringify(content, null, 2)}\n`;
      else throw new SchemaRefusal(`${name} must be an object, or null to remove it`);
    }
    const { errors } = validateSchemaFiles(files);
    if (errors.length)
      throw new SchemaRefusal(errors.map((e) => `${e.file}: ${e.message}`).join('\n'));
    const { steps } = (await answerOf(
      await engine('/api/admin/schema/plan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ files }),
      }),
    )) as { steps: Step[] };
    for (const name of Object.keys(changes)) {
      if (!Object.hasOwn(files, name)) rmSync(join(dir, name), { force: true });
    }
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), content);
    }
    if (steps.length === 0) return 'The instance matches the files: there is nothing to apply.';
    const lines = steps.map(
      (s) => `${s.change} ${s.target}  ${s.action}${s.destructive ? '  (loses data)' : ''}`,
    );
    return `${lines.join('\n')}\n\nNothing is changed yet. A person applies it with: zveltio schema apply --dir ${dir}`;
  }

  return {
    tools: TOOLS,
    run: (name, args) => (name === 'read_schema' ? read(args.files) : propose(args.files)),
  };
}
