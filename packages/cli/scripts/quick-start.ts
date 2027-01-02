#!/usr/bin/env bun
/**
 * Does what `docs/platform/quick-start.md` says, from an empty folder to a page
 * used in a browser: its `bash` blocks run in order, and a block that names a
 * file writes it. So the page cannot say what does not work.
 *
 *   bun packages/cli/scripts/quick-start.ts zveltio-engine:ci
 *
 * Only what a release would bring is put in its place: the engine image, this
 * CLI and this SDK (built). `CHROME_PATH` names a browser; without it, Chrome.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { chromium } from '@playwright/test';
import { $ } from 'bun';

const image = process.argv[2];
if (!image) throw new Error('usage: quick-start.ts <engine image>');
const packages = resolve(import.meta.dir, '../..');
const work = mkdtempSync(join(tmpdir(), 'zv-quick-'));
const env = { ...process.env, XDG_CONFIG_HOME: join(work, 'config') };
const app = join(work, 'todo');
let server: Bun.Subprocess | undefined;

const step = (text: string) => console.log(`\n▸ ${text}`);

async function command(line: string) {
  step(line);
  if (line === 'mkdir todo && cd todo') {
    mkdirSync(join(app, 'node_modules/.bin'), { recursive: true });
    return;
  }
  if (line === 'bun add -d @zveltio/cli') {
    const shim = `#!/bin/sh\nexec bun "${packages}/cli/src/index.ts" "$@"\n`;
    writeFileSync(join(app, 'node_modules/.bin/zveltio'), shim, { mode: 0o755 });
    return;
  }
  if (line === 'bun add @zveltio/sdk') {
    await $`bun pm pack --destination ${work}`.cwd(join(packages, 'sdk')).quiet();
    const [file] = [...new Bun.Glob('zveltio-sdk-*.tgz').scanSync(work)];
    await $`bun add ${join(work, file!)}`.cwd(app).env(env).quiet();
    return;
  }
  if (line.startsWith('bun index.html')) {
    server = Bun.spawn(line.split(' '), { cwd: app, env, stdout: 'ignore', stderr: 'inherit' });
    return;
  }
  const run = line.replace(/^bunx zveltio local$/, `bunx zveltio local --image ${image}`);
  const code = await Bun.spawn(['sh', '-c', run], {
    cwd: app,
    env,
    stdout: 'inherit',
    stderr: 'inherit',
  }).exited;
  if (code !== 0) throw new Error(`exit ${code}: ${line}`);
}

/** Two people use the page; the second does not see what the first wrote. */
async function use() {
  step('two people use the page');
  const path = process.env.CHROME_PATH;
  const browser = await chromium.launch(path ? { executablePath: path } : { channel: 'chrome' });
  const page = await browser.newPage();
  page.setDefaultTimeout(15_000);
  try {
    await page.goto('http://localhost:5173');
    const enter = async (email: string, button: string) => {
      await page.getByPlaceholder('E-mail').fill(email);
      await page.getByPlaceholder('Password').fill('correct horse battery');
      await page.getByRole('button', { name: button }).click();
      await page.getByRole('button', { name: 'Sign out' }).waitFor();
    };
    const items = page.getByRole('listitem');
    const add = async (title: string) => {
      const input = page.getByPlaceholder('What is to be done?');
      await input.fill(title);
      await input.press('Enter');
      await items.filter({ hasText: title }).waitFor();
    };
    await enter('ana@example.com', 'Create an account');
    await add('Buy cable');
    await page.getByRole('checkbox').click();
    await page.getByRole('button', { name: 'Sign out' }).click();
    await enter('ion@example.com', 'Create an account');
    await add('Call Ana');
    if ((await items.count()) !== 1) throw new Error('Ion sees a task that is not theirs');
    await page.getByRole('button', { name: 'Sign out' }).click();
    await enter('ana@example.com', 'Sign in');
    await items.filter({ hasText: 'Buy cable' }).waitFor();
    if (!(await page.getByRole('checkbox').isChecked())) throw new Error('The mark was not kept');
  } catch (error) {
    console.error(`The page shows:\n${await page.locator('body').innerText()}`);
    throw error;
  } finally {
    await browser.close();
  }
}

const started = performance.now();
try {
  const doc = readFileSync(resolve(packages, '../docs/platform/quick-start.md'), 'utf8');
  for (const [, info, body] of doc.matchAll(/^```(\S+(?: \S+)?)\n([\s\S]*?)^```$/gm)) {
    const [language, file] = info!.split(' ');
    if (file) {
      step(`write ${file}`);
      mkdirSync(dirname(join(app, file)), { recursive: true });
      writeFileSync(join(app, file), body!);
    } else if (language === 'bash') {
      for (const line of body!.trim().split('\n')) await command(line);
    }
  }
  if (!server) throw new Error('quick-start.md starts no page');
  await use();
  console.log(`\n✓ quick start: ${Math.round((performance.now() - started) / 1000)} s`);
} finally {
  server?.kill();
  const list = await $`docker compose ls -a --format json`.quiet().nothrow().text();
  const name = list.match(/"(zveltio-todo-[a-z0-9]+)"/)?.[1];
  if (name) {
    if (!process.exitCode)
      await $`docker compose -p ${name} logs --tail 5 engine`.quiet().nothrow();
    await $`docker compose -p ${name} down --volumes`.quiet().nothrow();
  }
  rmSync(work, { recursive: true, force: true });
}
