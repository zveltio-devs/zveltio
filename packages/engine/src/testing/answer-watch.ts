/** Watches what the harness's app answers, against `routes/api-answers.json` (answer-shapes.ts). */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Hono } from 'hono';
import { API_GROUPS } from '../routes/api-groups.js';
import { type Answers, mergeAnswers, misfits, shapeOf } from './answer-shapes.js';

/** Where a recording run leaves what it saw, one file per process and test file. */
export const RECORDED_DIR = join(import.meta.dir, '../../.answers');

/**
 * The routes of the contract that answer, in the order they do. A middleware is
 * registered like one, so it is told by its `next`: only a handler takes the context alone.
 */
export const contractRoutes = (app: Hono) =>
  app.routes.filter(
    (r) =>
      r.method !== 'ALL' &&
      r.handler.length < 2 &&
      !r.path.includes('*') &&
      r.path.startsWith('/api/') &&
      API_GROUPS[r.path.split('/')[2] ?? ''] === 'v1',
  );

/** `/api/users/:id` for a path it serves. */
function routeFinder(app: Hono) {
  const routes = contractRoutes(app).map((r) => ({
    method: r.method,
    path: r.path,
    pattern: new RegExp(
      `^${r.path
        .split('/')
        .map((s) => {
          const param = /^:\w+(?:\{(.+)\})?$/.exec(s);
          if (param) return param[1] ?? '[^/]+';
          return s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
        })
        .join('/')}$`,
    ),
  }));
  return (method: string, path: string): string | undefined => {
    const found = routes.find((r) => r.method === method && r.pattern.test(path))?.path;
    // Better Auth answers a wildcard: its own paths are words, a token in one is not.
    if (!found && path.startsWith('/api/auth/'))
      return path.split('/').every((s) => /^[a-z0-9-]{0,40}$/.test(s)) ? path : undefined;
    return found;
  };
}

export function watchAnswers(app: Hono, known: Answers): void {
  const recording = process.env.ANSWERS === 'record';
  if (process.env.ANSWERS === 'off') return;
  const seen: Answers = {};
  let find: ReturnType<typeof routeFinder> | undefined;
  const inner = app.fetch;
  app.fetch = async (req, ...rest) => {
    const res = await inner(req, ...rest);
    const { pathname } = new URL(req.url);
    // Health answers the same whether well (200) or not (503).
    const success = res.ok || (res.status === 503 && pathname.startsWith('/api/health'));
    if (!success || !(res.headers.get('content-type') ?? '').startsWith('application/json'))
      return res;
    if (API_GROUPS[pathname.split('/')[2] ?? ''] !== 'v1' || pathname === '/api/openapi.json')
      return res;
    find ??= routeFinder(app);
    const path = find(req.method, pathname);
    if (!path) return res;
    const op = `${req.method} ${path}`;
    const text = await res.clone().text();
    if (!text) return res;
    const shape = shapeOf(JSON.parse(text), op);
    if (recording) {
      const before = JSON.stringify(seen[op]);
      mergeAnswers(seen, { [op]: { [res.status]: shape } });
      if (JSON.stringify(seen[op]) === before) return res;
      mkdirSync(RECORDED_DIR, { recursive: true });
      writeFileSync(join(RECORDED_DIR, `${process.pid}-${started}.json`), JSON.stringify(seen));
      return res;
    }
    const kept = known[op]?.[res.status];
    const why = kept ? misfits(kept, shape) : ['it is not described'];
    if (why.length) {
      throw new Error(
        `${op} answered ${res.status}, and packages/engine/src/routes/api-answers.json does not say so:\n` +
          why
            .slice(0, 10)
            .map((w) => `  - ${w}`)
            .join('\n') +
          '\nA field that went or changed breaks clients (docs/platform/api-compatibility.md). To describe a new ' +
          'one: ANSWERS=record bun test <this file> && bun run answers:merge',
      );
    }
    return res;
  };
}
const started = Date.now().toString(36);
