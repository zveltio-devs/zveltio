/** `zveltio translate`, run as a person runs it, with a command that stands in for a model. */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { answersIn, messageOf, requestFor } from './translate.js';

const CLI = join(import.meta.dir, '..', 'index.ts');
const root = mkdtempSync(join(tmpdir(), 'zv-translate-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const files = {
  declarations: ['local countPlural = count: plural'],
  match: { 'countPlural=one': '{count} file', 'countPlural=*': '{count} files' },
};
const EN = { title: 'Tenants', hello: 'Hello, {name}', files };
const GOOD = {
  title: 'Firme',
  hello: 'Salut, {name}',
  files: { one: '{count} fișier', few: '{count} fișiere', '*': '{count} de fișiere' },
};

let dir = '';
let n = 0;
beforeEach(() => {
  dir = join(root, String(n++));
  write('en.json', EN);
  write('ro.json', { title: 'Firmele mele' });
});
const write = (name: string, value: unknown) => {
  Bun.spawnSync(['mkdir', '-p', dir]);
  writeFileSync(join(dir, name), typeof value === 'string' ? value : JSON.stringify(value));
};
const read = (name: string) => JSON.parse(readFileSync(join(dir, name), 'utf8'));
const run = (...args: string[]) => {
  const r = Bun.spawnSync([process.execPath, CLI, 'translate', dir, ...args]);
  return { code: r.exitCode, out: `${r.stdout}${r.stderr}` };
};
/** A command that keeps what it was asked and answers with `answer`. */
const model = (answer: unknown) => {
  write('answer.txt', `Here it is:\n\`\`\`json\n${JSON.stringify(answer)}\n\`\`\`\n`);
  return `cat > "${dir}/asked.txt"; cat "${dir}/answer.txt"`;
};

describe('zveltio translate', () => {
  test('drafts what is missing, in the order of the English file, and leaves the rest alone', () => {
    const { code, out } = run('--with', model({ ...GOOD, title: 'Altceva' }));
    expect(out).toContain('ro  0 missing, 2 drafted now, 2 drafts nobody has read');
    expect(code).toBe(0);
    const ro = read('ro.json');
    expect(Object.keys(ro)).toEqual(['title', 'hello', 'files']);
    expect(ro.title).toBe('Firmele mele');
    expect(ro.files.match['countPlural=few']).toBe('{count} fișiere');
    // The one that is there was not even asked for.
    expect(Object.keys(read('asked.txt').texts)).toEqual(['hello', 'files']);
  });

  test('a draft somebody changed is theirs, and --read ends the list', () => {
    run('--with', model(GOOD));
    expect(Object.keys(read('drafts/ro.json'))).toEqual(['hello', 'files']);
    write('ro.json', { ...read('ro.json'), hello: 'Bună, {name}' });
    expect(run().out).toContain('ro  0 missing, 1 drafts nobody has read');
    expect(run('--read').code).toBe(1);
    expect(run('--read', '--locale', 'ro').out).toContain('0 drafts nobody has read');
    expect(existsSync(join(dir, 'drafts/ro.json'))).toBe(false);
    expect(read('ro.json').hello).toBe('Bună, {name}');
  });

  test('an answer that breaks a rule is not written, and says why', () => {
    const { code, out } = run('--with', model({ hello: 'Salut', files: { one: 'x', '*': 'y' } }));
    expect(code).toBe(1);
    expect(out).toContain('hello: the placeholders are not {name}');
    expect(out).toContain('files: has no "countPlural=few"');
    expect(read('ro.json')).toEqual({ title: 'Firmele mele' });
  });

  test('a command that fails writes nothing and is named', () => {
    const { code, out } = run('--with', 'exit 3');
    expect(code).toBe(1);
    expect(out).toContain('"exit 3" ended with code 3');
    expect(run('--with', 'echo sorry').out).toContain('the answer holds no JSON object');
  });

  test('--json asks and --from answers, for a new language too', () => {
    const asked = JSON.parse(run('--json', '--locale', 'ro,pt').out);
    expect(Object.keys(asked)).toEqual(['ro', 'pt']);
    expect(asked.pt.task).toContain('Portuguese');
    write('answers', { ro: { title: 'Furat', hello: 'Salut, {name}' } });
    const { out } = run('--from', join(dir, 'answers'), '--locale', 'ro');
    expect(out).toContain('ro  1 missing, 1 drafted now');
    expect(read('ro.json').title).toBe('Firmele mele');
  });
});

describe('the request and its answer', () => {
  test('gives the forms of the language and the terms the texts have', () => {
    const request = requestFor('ro', EN, {
      tenant: { use: 'firmă' },
      webhook: { use: 'webhook' },
    });
    expect(request.glossary).toEqual({ tenant: 'firmă' });
    expect(request.rules.join(' ')).toContain('the forms "few", "one", "*"');
    expect(request.texts.files).toEqual({ one: '{count} file', '*': '{count} files' });
  });

  test('refuses a word the glossary rules out', () => {
    const glossary = { tenant: { use: 'firmă', never: ['tenan[tț]'] } };
    expect(messageOf('ro', 'title', 'Tenants', 'Tenanți', glossary)).toEqual({
      refused: 'says "Tenanț" for tenant: use "firmă"',
    });
  });

  test('finds the object in an answer that wraps it', () => {
    expect(answersIn('Sure! {"a":"b"} Done.')).toEqual({ a: 'b' });
    expect(() => answersIn('no')).toThrow('no JSON object');
  });
});
