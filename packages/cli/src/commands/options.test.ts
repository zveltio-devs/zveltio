// Options as a person types them: commander names `--no-build` `build: false`, and a
// default on the option hides the environment variable the command reads.
import { afterAll, describe, expect, it } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

const CLI = join(import.meta.dir, '../index.ts');
const root = mkdtempSync(join(tmpdir(), 'zv-cli-options-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function executable(path: string, script: string): string {
  writeFileSync(path, `#!/bin/sh\n${script}\n`);
  chmodSync(path, 0o755);
  return path;
}

function zveltio(args: string[], cwd: string, env: Record<string, string> = {}): string {
  const { PORT: _p, DEPLOY_TAG: _t, DOCKER_REGISTRY: _r, ...inherited } = process.env;
  const r = Bun.spawnSync(['bun', CLI, ...args], {
    cwd,
    env: { ...inherited, HOME: root, ...env } as Record<string, string>,
    timeout: 30_000,
  });
  expect({ code: r.exitCode, err: `${r.stderr}` }).toMatchObject({ code: 0 });
  return `${r.stdout}`;
}

describe('zveltio deploy', () => {
  const cwd = join(root, 'app');
  mkdirSync(join(root, 'bin'), { recursive: true });
  mkdirSync(cwd);
  writeFileSync(join(cwd, 'package.json'), '{"name":"shop"}');
  writeFileSync(join(cwd, 'Dockerfile'), 'FROM scratch\n');
  const calls = join(root, 'docker-calls');
  // Says what it was asked, does nothing.
  executable(join(root, 'bin', 'docker'), `echo "$@" >> "${calls}"`);

  const deploy = (args: string[], env: Record<string, string> = {}) => {
    writeFileSync(calls, '');
    zveltio(['deploy', ...args], cwd, {
      PATH: `${join(root, 'bin')}${delimiter}${process.env.PATH}`,
      ...env,
    });
    return readFileSync(calls, 'utf8')
      .trim()
      .split('\n')
      .map((line) => line.split(' ')[0]!)
      .filter((verb) => verb !== 'version');
  };

  it('--no-build pushes the image there is; --no-push only builds', () => {
    const registry = ['--registry', 'ghcr.io/me'];
    expect(deploy([...registry, '--no-build'])).toEqual(['push']);
    expect(deploy([...registry, '--no-push'])).toEqual(['build']);
    expect(deploy(registry)).toEqual(['build', 'push']);
  }, 60_000);

  it('refuses to build where there is no Dockerfile, and writes none', () => {
    const empty = join(root, 'empty');
    mkdirSync(empty);
    const r = Bun.spawnSync(['bun', CLI, 'deploy'], {
      cwd: empty,
      env: { ...process.env, PATH: `${join(root, 'bin')}${delimiter}${process.env.PATH}` },
    });
    expect(r.exitCode).toBe(1);
    expect(`${r.stderr}`).toContain('No Dockerfile');
    expect(existsSync(join(empty, 'Dockerfile'))).toBe(false);
  }, 60_000);

  it('takes the tag from DEPLOY_TAG, and --tag over it', () => {
    const env = { DEPLOY_TAG: 'v7', DOCKER_REGISTRY: 'ghcr.io/me' };
    deploy([], env);
    expect(readFileSync(calls, 'utf8')).toContain('push ghcr.io/me/shop:v7');
    deploy(['--tag', 'v8'], env);
    expect(readFileSync(calls, 'utf8')).toContain('push ghcr.io/me/shop:v8');
  }, 60_000);
});

it('zveltio start listens on PORT, and on --port over it', () => {
  const binary = executable(join(root, 'engine'), 'echo "port=$PORT"');
  const start = (args: string[], env = {}) =>
    zveltio(['start', '--binary', binary, ...args], root, env);
  expect(start([], { PORT: '4100' })).toContain('port=4100');
  expect(start(['--port', '4200'], { PORT: '4100' })).toContain('port=4200');
  expect(start([])).toContain('port=3000');
}, 60_000);

it('zveltio extension pack --no-manifest-update leaves the manifest alone', () => {
  const dir = join(root, 'ext');
  mkdirSync(join(dir, 'engine'), { recursive: true });
  const manifest = JSON.stringify({ name: 'demo/ext', version: '1.0.0' });
  writeFileSync(join(dir, 'manifest.json'), manifest);
  writeFileSync(
    join(dir, 'engine', 'index.ts'),
    'export default { name: "demo/ext", register() {} };\n',
  );
  zveltio(['extension', 'pack', '--dir', dir, '--no-manifest-update'], root);
  expect(readFileSync(join(dir, 'engine', 'index.js'), 'utf8')).toContain('demo/ext');
  expect(readFileSync(join(dir, 'manifest.json'), 'utf8')).toBe(manifest);
}, 60_000);
