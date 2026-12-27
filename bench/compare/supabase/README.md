# The same work on Zveltio and on Supabase

One script starts each product the way its own command does for local work, does the same requests on both, and prints one
table. The latest table is in [`docs/platform/benchmarks.md`](../../../docs/platform/benchmarks.md).

```bash
docker compose version                    # Docker with Compose; ports 3000 and 54321 to 54324 free
npm install --prefix /tmp/sb supabase     # their CLI
SUPABASE_CLI=/tmp/sb/node_modules/.bin/supabase bun bench/compare/supabase/run.ts
```

Run it twice and keep the second: the first pulls the images. Nothing else should run on the machine.

| Variable | Default | |
|---|---|---|
| `ZVELTIO_IMAGE` | the release the CLI names | the engine image to measure |
| `BENCH_ROWS` | 10000 | notes each of the two people has |
| `BENCH_ITERATIONS` | 300 | requests one at a time; five times as many ten at a time |
| `BENCH_IDLE_S` | 60 | wait before the memory is read |

`run.ts zveltio` or `run.ts supabase` runs one side.

## What is the same

- **The data:** folders, and notes that name a folder. Two people have the same number of notes each, and a row rule lets
  each see only their own. In Supabase that is a policy written as their guide recommends: `(select auth.uid())`, for
  `authenticated`, with an index on the owner's column and the date.
- **The requests:** made as a signed-in person with a bearer token. Create answers the record it made; the list is the newest
  20, without a total, once alone and once with each note's folder.
- **Realtime:** the time from sending the write to its event arriving at a subscriber who may see the note.

## What is not

- Supabase starts everything `supabase start` starts, Studio and image service included. Zveltio's engine holds those in one
  process. Memory is what `docker stats` counts, summed.
- Each request to Zveltio also writes what Supabase's does not: a request log row and a revision of what changed.
- Supabase checks a signed token; Zveltio looks the session up, so a revoked one stops at once.
- No request limit on either: Supabase has none for local work, and Zveltio's is lifted for this machine.
- One machine runs the client, the engine and the database. The numbers compare two products there; they are not what either
  can do on a server.
