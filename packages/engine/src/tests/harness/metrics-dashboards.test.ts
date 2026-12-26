/**
 * The shipped Grafana dashboards and the metrics table in the docs name only what
 * `/metrics` serves. Half of them did not: a panel for a metric nobody emits reads
 * "No data" for ever, which looks like a quiet system.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { join } from 'node:path';
import { Glob } from 'bun';
import type { Hono } from 'hono';
import type { Database } from '../../db/index.js';
import { enqueueDDLJob, getDDLJob } from '../../lib/data/index.js';
import { executeFlow } from '../../lib/flows/index.js';
import {
  cacheHits,
  cacheMisses,
  webhookDeliveries,
  webhookDeliveryDuration,
  webhookRetries,
} from '../../lib/runtime/index.js';
import { dropTestCollection, getTestApp, harnessAvailable } from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const ROOT = join(import.meta.dir, '../../../../..');
/** What a scrape adds to every series, and what a histogram has. */
const ALWAYS = ['instance', 'job', 'le'];

interface Panel {
  title: string;
  targets?: { expr: string; legendFormat?: string }[];
}

d('what reads /metrics', () => {
  let app: Hono;
  let db: Database;
  const NAME = `hmetrics_${Date.now()}`;
  const before = process.env.METRICS_TOKEN;
  /** Each metric served, with its labels. */
  const served = new Map<string, Set<string>>();
  let scrape = '';

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    process.env.METRICS_TOKEN = 'scrape';
    // A counter is served from its first event on.
    cacheHits.inc({});
    cacheMisses.inc({});
    webhookDeliveries.inc({ status: 'success' });
    webhookDeliveryDuration.observe({}, 0.1);
    webhookRetries.inc({});
    // No such flow: a run that failed.
    expect((await executeFlow(db, crypto.randomUUID())).status).toBe('failed');
    const job = await enqueueDDLJob(db, 'create_collection', {
      name: NAME,
      fields: [{ name: 'title', type: 'text' }],
    });
    while ((await getDDLJob(db, job))?.status !== 'completed') await Bun.sleep(100);
    await app.request('/api/health');
    const res = await app.request('/metrics', { headers: { authorization: 'Bearer scrape' } });
    expect(res.status).toBe(200);
    scrape = await res.text();
    for (const line of scrape.split('\n')) {
      const m = /^([a-z_]+)(?:\{(.*)\})? [\d.e+-]+$/.exec(line);
      if (!m) continue;
      const labels = served.get(m[1]!) ?? new Set();
      for (const l of (m[2] ?? '').matchAll(/([a-z_]+)="/g)) labels.add(l[1]!);
      served.set(m[1]!, labels);
    }
  });

  afterAll(async () => {
    if (db) await dropTestCollection(db, NAME);
    if (before === undefined) delete process.env.METRICS_TOKEN;
    else process.env.METRICS_TOKEN = before;
  });

  it('counts a flow run and a schema job by how they ended', () => {
    expect(scrape).toMatch(/^flow_runs_total\{status="failed"\} \d+$/m);
    expect(scrape).toMatch(/^schema_jobs_total\{status="success",type="create_collection"\} \d+$/m);
  });

  it('every dashboard panel asks for a metric and labels that are served', async () => {
    const wrong: string[] = [];
    let panels = 0;
    const files = ['grafana', 'observability/grafana'].flatMap((dir) => [
      ...new Glob(`${dir}/dashboards/*.json`).scanSync(ROOT),
    ]);
    for (const file of files) {
      const board = (await Bun.file(join(ROOT, file)).json()) as { panels: Panel[] };
      for (const panel of board.panels) {
        for (const { expr, legendFormat = '' } of panel.targets ?? []) {
          panels++;
          const metrics = [...expr.matchAll(/\b[a-z]+_[a-z_]+\b(?!\s*\()/g)].map((m) => m[0]);
          const names = metrics.filter((m) => m !== 'histogram_quantile');
          const labels = [
            ...[...expr.matchAll(/([a-z_]+)\s*(?:=~|!=|!~|=)\s*"/g)].map((m) => m[1]!),
            ...[...expr.matchAll(/by \(([^)]*)\)/g)].flatMap((m) => m[1]!.split(/,\s*/)),
            ...[...legendFormat.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]!),
          ];
          const known = new Set([...ALWAYS, ...names.flatMap((n) => [...(served.get(n) ?? [])])]);
          const absent = [
            ...names.filter((n) => !served.has(n)),
            ...labels.filter((l) => !known.has(l)),
          ];
          if (names.length === 0 || absent.length > 0) {
            wrong.push(`${file}: "${panel.title}" asks for ${absent.join(', ') || 'nothing'}`);
          }
        }
      }
    }
    expect(panels).toBeGreaterThan(20);
    expect(wrong).toEqual([]);
  });

  it('the documentation lists the metrics that are served, all of them', async () => {
    const doc = await Bun.file(join(ROOT, 'docs/platform/monitoring.md')).text();
    const table = doc.slice(doc.indexOf('| Metric | Type'), doc.indexOf('\n## Grafana'));
    const listed = [...table.matchAll(/^\| (.+?) \| /gm)].flatMap((row) =>
      [...row[1]!.matchAll(/`([a-z_]+)`/g)].map((m) => m[1]!),
    );
    const families = new Set([...served.keys()].map((n) => n.replace(/_(bucket|sum|count)$/, '')));
    expect(listed.sort()).toEqual([...families].sort());
  });
});
