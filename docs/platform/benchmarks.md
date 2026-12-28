# Benchmarks

Measured numbers for the Zveltio engine, and the suite that produces them.
Every figure on this page comes from `bench/` in this repository and can be
re-run with the commands below.

## Latest run (2026-09-30, master `710d7e76`)

One developer machine, not a dedicated benchmark host:

| Component | Spec |
|---|---|
| CPU | 4 vCPU Intel Xeon Gold 5317 |
| RAM | 8 GB |
| PostgreSQL | 18.6, same host, default config |
| Bun | 1.3.14 |
| Valkey | none (direct database path) |
| Engine | `NODE_ENV=test` (as the CI perf job; disables rate limiting), single process |

`bench/runner.ts`, 50 warm-up requests, 500 measured requests per row,
authenticated as a `god` user on a fresh collection. Latency is wall-clock
from the client, nearest-rank percentiles.

**Sequential (concurrency 1):**

| Operation | p50 | p95 | p99 | ops/s |
|---|---|---|---|---|
| `POST` create | 4.9 ms | 8.7 ms | 11.5 ms | 182 |
| `GET` by id | 2.5 ms | 5.3 ms | 8.3 ms | 333 |
| `PATCH` | 4.4 ms | 8.9 ms | 12.8 ms | 199 |
| `DELETE` | 4.1 ms | 7.1 ms | 10.2 ms | 218 |
| List, page 1 (5k rows) | 4.3 ms | 6.7 ms | 9.1 ms | 210 |
| List, page 250 (offset) | 4.8 ms | 7.7 ms | 9.9 ms | 187 |
| List, cursor | 3.7 ms | 6.2 ms | 8.4 ms | 239 |
| Realtime: `POST` → WebSocket event | 3.4 ms | 5.5 ms | 7.2 ms | — (n=50) |

**Concurrency 10 (CRUD only; the list and realtime benches run sequentially):**

| Operation | p50 | p95 | p99 | ops/s |
|---|---|---|---|---|
| `POST` create | 27.0 ms | 38.3 ms | 42.2 ms | 360 |
| `GET` by id | 16.2 ms | 23.1 ms | 26.5 ms | 595 |
| `PATCH` | 25.8 ms | 33.2 ms | 37.4 ms | 379 |
| `DELETE` | 26.0 ms | 36.4 ms | 43.5 ms | 370 |

Throughput roughly doubles from 1 to 10 clients on 4 vCPU while latency
grows about fivefold: the host is saturated, engine and database share it.
Treat these as the shape of the curve on small hardware, not as a ceiling.

Not measured on this run: sign-in, edge functions under load, memory over
time, cold start. See [what is not published](#what-is-not-published).

## Next to Supabase (2026-12-27)

The same work on both, on one machine, one after the other: each product as its own command starts it for local work
(`zveltio local`, `supabase start`, CLI 3.8.0), two people with 10 000 notes each, and a rule that shows each their own.
The script, what is the same and what is not: [`bench/compare/supabase`](../../bench/compare/supabase/README.md).

| | Zveltio, before | Zveltio | Supabase |
|---|---|---|---|
| Containers | 3 | 3 | 12 |
| Start, images on the machine | 16 s | 11 s | 28 s |
| Memory, 60 s after the start | 283 MB | 254 MB | 1544 MB |
| Memory, after the work below | 544 MB | 518 MB | 1762 MB |
| create, one at a time: p50 / p95 | 16.8 ms / 22.8 ms | 10.5 ms / 13.8 ms | 3.2 ms / 4.5 ms |
| get, one at a time: p50 / p95 | 7.3 ms / 10.3 ms | 5.1 ms / 7.3 ms | 2.8 ms / 3.8 ms |
| list, one at a time: p50 / p95 | 5.6 ms / 8.5 ms | 4.0 ms / 5.6 ms | 3.2 ms / 4.3 ms |
| list with its folder, one at a time: p50 / p95 | 13.8 ms / 19.1 ms | 8.0 ms / 10.3 ms | 3.8 ms / 5.0 ms |
| create, ten at a time | 268/s | 432/s | 1112/s |
| get, ten at a time | 475/s | 697/s | 1414/s |
| list, ten at a time | 501/s | 1014/s | 1247/s |
| list with its folder, ten at a time | 210/s | 408/s | 988/s |
| Write to realtime event: p50 / p95 | 17.0 ms / 20.5 ms | 11.9 ms / 15.9 ms | 420.7 ms / 425.6 ms |

"Before" is the engine of the night before, measured again the same hour. The machine is a 4-CPU, 15 GB virtual one that also
ran the client, and its speed changes from hour to hour (Supabase's create took 2.0 ms on it the night before): compare
the columns, not the milliseconds. It is not what either does on a server.

Zveltio takes a fraction of the memory, starts sooner, and a write reaches a subscriber far sooner. **Supabase answers a
single request 1.3 to 3.3 times faster**; it was 1.8 to 5.3 times.

### The index of a row rule (2026-12-28)

The same script on another machine, 4 CPU and 16 GB, after the engine began to index the field of a rule that names the caller
([multi-tenancy.md](multi-tenancy.md#the-index-a-rule-reads-by)). Zveltio's image was built from source, on Debian instead of Alpine, and the memory
was read after 20 seconds.

| | Zveltio, before | Zveltio | Supabase |
|---|---|---|---|
| Memory, after the work | not read | 553 MB | 1939 MB |
| create, one at a time: p50 / p95 | 5.9 ms / 8.9 ms | 5.7 ms / 7.4 ms | 1.6 ms / 2.0 ms |
| get, one at a time: p50 / p95 | 2.9 ms / 4.3 ms | 2.5 ms / 3.1 ms | 1.3 ms / 1.6 ms |
| list, one at a time: p50 / p95 | 2.7 ms / 4.0 ms | 2.1 ms / 2.9 ms | 1.6 ms / 1.8 ms |
| list with its folder, one at a time: p50 / p95 | 20.5 ms / 22.6 ms | 4.4 ms / 5.8 ms | 2.0 ms / 3.2 ms |
| create, ten at a time | 622/s | 660/s | 1660/s |
| get, ten at a time | 937/s | 1089/s | 2292/s |
| list, ten at a time | 1026/s | 1142/s | 1837/s |
| list with its folder, ten at a time | 179/s | 507/s | 1466/s |
| Write to realtime event: p50 / p95 | 5.7 ms / 8.0 ms | 5.9 ms / 7.6 ms | 414.4 ms / 417.0 ms |

The list with its folder is the one the index changes: on tables filled a moment ago, which Postgres had not analyzed yet, it read every note and
sorted them. The plain list is answered from the cache. Small differences in the other rows are the machine's. Supabase's side of this script has
such an index because their guide asks for it, by hand.

The script has two people. With 500 people and 320 000 notes, the newest 20 of one's own took 24 ms and now take 5.5; for a newcomer with five notes,
37 ms and now 4.5. Not helped: someone whose thousands of notes are all older than everyone else's still waits for 49 ms, because Postgres assumes
they are spread evenly.

### Where the rest goes

What a create does here and not there, in milliseconds of the statement, measured on the same database:

| | |
|---|---|
| The revision: what changed, by whom, for history and `?as_of=` | 0.6 |
| Who hears of the write: webhooks and flows, queued in the same transaction | 0.5 |
| The record read back through the caller's column rules | 0.5 |
| The tenants, identity and rights of the caller, told to Postgres so that it enforces them too (every request) | 0.7 |

Together about 2.3 ms of the 7 ms between the two. The request log row is written after the answer. The session is looked up on
every request, so a revoked one stops at once; Supabase trusts a signed token until it expires.

The rest is not one thing. A read costs 1.75 ms of processor time in the engine, spread over routing, building the statement, the
socket and the log, with nothing above 7 %, and 1.6 ms in Postgres, more than a third of it parsing and planning statements that are not
prepared: a prepared one fails when a field is added under it.

One engine uses one processor core. Two and three engines on this machine answered 997 and 891 reads a second where one
answered 791, and 1037 and 1441 lists where one answered 898: Postgres, the client and the engines were sharing four
cores, and those were full. More engines ([horizontal-scaling.md](horizontal-scaling.md)) help where there are cores for them.

## Reproducing

```bash
# 1. A database with the extensions the engine needs
createdb zveltio_bench
psql -d zveltio_bench -c 'CREATE EXTENSION pg_trgm; CREATE EXTENSION vector;'
DATABASE_URL=postgresql://localhost/zveltio_bench bun packages/engine/src/db/migrate.ts

# 2. The engine
DATABASE_URL=postgresql://localhost/zveltio_bench \
BETTER_AUTH_SECRET=$(openssl rand -hex 32) \
NODE_ENV=test ZVELTIO_REGISTRATION_ENABLED=1 \
bun packages/engine/src/index.ts &

# 3. A bench user with the god role
curl -sf -X POST http://localhost:3000/api/auth/sign-up/email \
  -H 'Content-Type: application/json' \
  -d '{"email":"admin@example.com","password":"bench-4821-pass","name":"Admin"}'
psql -d zveltio_bench -c "UPDATE \"user\" SET role = 'god' WHERE email = 'admin@example.com'"

# 4. The suite (crud, list, realtime; cold start with BENCH_COLDSTART=1)
BENCH_ITERATIONS=500 BENCH_WARMUP=50 BENCH_CONCURRENCY=1 bun run bench/runner.ts
```

Results go to `bench/results/latest.json`. `bench/README.md` lists every
knob (`BENCH_CONCURRENCY`, `BENCH_SKIP`, `BENCH_VARIANT`, …).

### CI regression check

The `Perf Smoke` job in `.github/workflows/ci.yml` runs `bench/ci-check.ts`
on every PR. It fails only on a catastrophic regression — a p95 roughly ten
times over a baseline — because shared CI runners are too noisy to catch
drift. The budgets and the reasoning live in the header of `ci-check.ts`.

## Workload notes

### Edge functions: one runner, and what it costs

Edge functions run in a fresh Bun process per invocation: OS-process
isolation, a kernel memory ceiling, a minimal environment.

**Measured per INVOCATION, warmed, median of 15 on one machine:**

| runner | median | p90 |
| --- | --- | --- |
| subprocess, spawned on demand | 42.6 ms | 44.6 ms |
| subprocess, pre-spawned | 13.4 ms | — |
| in-process Worker (removed) | 31.8 ms | 37.1 ms |

The Worker mode was removed rather than tuned. It could not be given a
memory ceiling — Bun ignores a Worker's `resourceLimits`, measured: one
capped at 64 MB allocated 4 GB and reported success — and it was not
the fast option either, once a pre-spawned process was measured against
it.

This section previously said "~30 ms startup" against "~1 ms startup"
and called the subprocess "roughly 40× slower in throughput". Those
figures describe RUNNER STARTUP in isolation, not a call: an invocation
pays transpilation, compilation, the globals lockdown and a round trip
on either runner. Quoting a startup cost as if it were request latency
made the safe default look forty times more expensive than it is —
which is the kind of number that gets a boundary switched off.

This page said the opposite until 2026-09-03 — it named `worker` as the
default, contradicting the code (`lib/edge-function-runner.ts`), the
README, AGENTS.md and SECURITY.md. It is the public document, so an
operator reading it would have believed untrusted code ran in-process by
default, and would have sized capacity against the wrong startup cost.

### Write scope: writing the units below your own

A `write_scope: "subtree"` member writes rows of the units below their own
(ADR 0075). Each bulk request groups its rows by unit and runs each group in
that unit's window: two extra statements per group, none for a row of the
member's own unit.

**Measured 2026-12-12, 100 000 rows through the bulk routes (500 a request),
insert / update / delete, median of 3, engine and Postgres on one machine:**

| variant | ms | ratio to `self` |
| --- | --- | --- |
| `self`, before write scope existed | 132 262 / 187 438 / 54 035 | — |
| `self` | 131 290 / 188 884 / 53 618 | 1.00 / 1.00 / 1.00 |
| `subtree`, rows over 10 units | 183 997 / 274 632 / 85 446 | 1.40 / 1.45 / 1.59 |
| `subtree`, rows over 500 units | 259 692 / 355 749 / 240 706 | 1.98 / 1.88 / 4.49 |

A `self` writer pays nothing (within 1 % of the release before). The cost
grows with the number of units in ONE request, not with the rows: 500 rows
over 500 units is the worst case, one row per window, and the delete — the
cheapest statement — shows the per-window cost most. Rows of one unit sent
together cost what they cost a `self` writer.

Re-run: `ZV_BENCH_WRITE_SCOPE=1 bun test --timeout 86400000
src/tests/harness/write-scope-bench.test.ts` from `packages/engine`, with
`TEST_DATABASE_URL` set (`ZV_BENCH_ROWS`, `ZV_BENCH_REPS` to resize).

## What is not published

- **Sign-in throughput, edge functions under load, memory over time, cold
  start.** The suite has a cold-start bench (`BENCH_COLDSTART=1`) and a soak
  driver (`bench/soak.ts`, RSS slope and late-window p95); their results are
  not on this page yet.
- **Multi-tenant overhead.** Not measured separately, except write scope above.
- **Engine and database on separate hosts.** Network round-trips dominate and
  vary by topology.
- **Valkey enabled.** Cached reads would be faster; the table above is the
  direct database path.

Numbers on this page were previously labelled "alpha.99" and described a
dedicated host, load generator and scenario files that are not in this
repository. They were replaced on 2026-09-30 by the run above.
