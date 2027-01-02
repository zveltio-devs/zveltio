#!/usr/bin/env bun
/**
 * The answers the API gives (packages/engine/src/routes/api-answers.json, ADR
 * 0097) against those of the branch this goes into. What a client may not
 * survive has to be told: the `### Breaking` part of the changelog's Unreleased
 * section changes with it, or this fails.
 */
import { $ } from 'bun';
import { API_GROUPS } from '../packages/engine/src/routes/api-groups.js';
import { type Answers, breaks, openPlaces } from '../packages/engine/src/testing/answer-shapes.js';

const FILE = 'packages/engine/src/routes/api-answers.json';
const base = process.env.BASE_REF || 'origin/master';
const at = async (path: string) =>
  (await $`git show ${base}:${path}`.quiet().nothrow()).stdout.toString();

if ((await $`git rev-parse --verify --quiet ${base}`.quiet().nothrow()).exitCode !== 0) {
  console.error(`[api-answers] ${base} is not here: git fetch origin master, or set BASE_REF.`);
  process.exit(2);
}
const before = JSON.parse((await at(FILE)) || '{}') as Answers;
const after = (await Bun.file(FILE).json()) as Answers;
const broken: string[] = [];
for (const [op, byStatus] of Object.entries(before)) {
  if (API_GROUPS[op.split('/')[2] ?? ''] !== 'v1') continue;
  for (const [status, shape] of Object.entries(byStatus)) {
    const now = after[op]?.[status];
    // The caller's own data, on both sides: `OPEN` may name a place only now.
    if (now)
      broken.push(...breaks(openPlaces(shape, op), now).map((w) => `${op} (${status}): ${w}`));
    else broken.push(`${op}: ${after[op] ? `no ${status} any more` : 'is gone'}`);
  }
}
const told = (log: string) =>
  /^## \[Unreleased\][\s\S]*?^### Breaking\n([\s\S]*?)(?=^#{2,3} |^\*\*|$(?![\s\S]))/m
    .exec(log)?.[1]
    ?.trim();
if (
  broken.length &&
  told(await at('CHANGELOG.md')) === told(await Bun.file('CHANGELOG.md').text())
) {
  console.error(`[api-answers] ${broken.length} change(s) a client may not survive:`);
  for (const b of broken.slice(0, 40)) console.error(`  - ${b}`);
  console.error(
    'Keep the answer as it was, or say it under "### Breaking" in the changelog (docs/platform/api-compatibility.md).',
  );
  process.exit(1);
}
console.log(
  `[api-answers] OK: ${Object.keys(after).length} operations${broken.length ? `, ${broken.length} breaking change(s) told in the changelog` : ''}.`,
);
