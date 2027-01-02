# Disaster Recovery — Operator Runbook

This is the runbook for restoring a Zveltio install after data loss, host
loss, or corruption. It is written for the *operator*, not the developer:
when the alarm fires at 03:00, this is the document you read top-to-bottom.

If you only remember one thing: **a backup you have never restored is a wish,
not a backup**. Run the quarterly drill (§ 6).

---

## 1. Targets

| Tier      | Use case                                | RPO       | RTO       |
| --------- | --------------------------------------- | --------- | --------- |
| **T1**    | Single-host (dev / small prod)          | ≤ 24 h    | ≤ 2 h     |
| **T2**    | Single-host with WAL archive (PITR)     | ≤ 5 min   | ≤ 2 h     |
| **T3**    | LXC on Proxmox Backup Server            | the job's interval | ≤ 30 min  |
| **T4**    | HA Postgres + S3 storage replication    | ≤ 1 min   | ≤ 15 min  |

- **RPO** (Recovery Point Objective): the maximum window of acceptable data
  loss. T2's "≤ 5 min" means up to 5 minutes of writes can be lost on
  catastrophic failure.
- **RTO** (Recovery Time Objective): the maximum acceptable outage. T3's
  "≤ 30 min" is from "PBS restore initiated" to "/api/health returns 200".

An install with a daily backup schedule (§ 3.1) is **T1**. An instance made after
`3.0.0-beta.152` has one from its first administrator on; an older one needs it made. T2 and T3
are documented below; T4 is out of scope for v1.

---

## 2. What needs to be backed up

| Component             | Where                                    | Lost if…                          | Backup mechanism                |
| --------------------- | ---------------------------------------- | --------------------------------- | ------------------------------- |
| Postgres database     | `pg_data` (server) or managed DB         | Disk dies / DROP TABLE            | built-in backup (engine roles + `pg_dump`) + WAL archive (PITR) |
| Valkey/Redis cache    | `appendonly.aof` / `dump.rdb`            | Process dies                      | AOF on disk; rebuildable        |
| File storage          | `STORAGE_LOCAL_DIR` or S3 bucket               | Filesystem corruption / bucket    | rsync / S3 versioning           |
| Engine binary         | `/usr/local/bin/zveltio`                 | rm by accident                    | Run the installer again (§ 4 A) |
| Extensions cache      | `EXTENSIONS_DIR` (default `~/.zveltio/extensions`) | Filesystem loss          | Re-install from marketplace     |
| **Secrets / keys**    | `.env`                                   | Lost forever = unrecoverable data | Encrypted offsite copy          |
| TLS certificates      | reverse proxy (caddy / nginx)            | Renewal failure                   | Backup proxy config             |

> ⚠️  **Lose `BETTER_AUTH_SECRET` and you lose every existing session token.
> Lose `FIELD_ENCRYPTION_KEY` and any encrypted field becomes unreadable
> ciphertext — no recovery is possible.** Keep these in an offline keystore
> (1Password, vault, sealed envelope), not in the same backup blob as the DB.

---

## 3. Backup procedures

### 3.1 T1 — Nightly logical dump (default)

Built-in. Triggered via `POST /api/backup`, a backup schedule or the Studio
"Backups" page; writes one gzip archive to `BACKUP_DIR` (default
`.backups` in the local storage directory: `/opt/zveltio/storage/.backups` on a
native install, `/data/storage/.backups` on its volume in Docker and Helm). That
is the same disk as the files: point `BACKUP_DIR` at another one, or copy the
archives away.. Keeps each schedule's `retention_count` newest
backups, and the 20 newest that no schedule made; the list shows all of them,
and the 20 newest that are running or failed.

A backup whose engine stopped while it was dumping is marked failed, and its
unfinished file is deleted, within a minute of the engine running again (at the
earliest 15 minutes after the backup started, and once no `pg_dump` is connected
to the database).

The archive opens with the engine's own database roles — `CREATE ROLE … NOLOGIN`
for each one this database's grants name, only where it is absent, with no
password and no grant — and `pg_dump`'s plain SQL follows. Roles belong to the
cluster, so `pg_dump` alone does not carry them; this is what lets the archive
restore onto a new server in one command (§ 4 Scenario B). It needs no
superuser to take, unlike `pg_dumpall --roles-only`.

A new instance has the schedule *Daily backup*: 02:00 on the engine's clock, seven kept
on this disk, a mail to the first administrator when a run fails (once a
[mail server](configuration.md#mail-server) is set). Change, pause or delete it like any other.

To add one, make a **backup schedule**, not a system `cron` calling the
API. In Studio: Backups, *New schedule*. Over the API, `POST
/api/backup/schedules`, for example
`{"name":"nightly","cron_expression":"0 3 * * *","retention_count":7}`, as an
instance admin: a signed-in session with the configuration step-up open (the
sequence is in [`agents.md`](../agents.md), step-up section). The time is on the
server's clock. The
engine runs due schedules itself (`lib/backup/scheduler.ts`, a one-minute tick,
once per occurrence across replicas). A schedule fires only while an engine is
running: an occurrence missed while it was down runs once at the next tick.

| Setting | Default | |
|---|---|---|
| `cron_expression` | required | 5 fields, on the engine's clock (`TZ`). One that names no time is refused with `400` |
| `retention_count` | `7` | How many of this schedule's backups to keep |
| `storage_destination` | `local` | `s3` and `both` also copy the backup to the configured object storage, under `s3_prefix` |
| `notify_emails` | none | Mailed when a run fails, or when its copy cannot be uploaded. Needs a [mail server](configuration.md#mail-server) |
| `notify_on_failure` | `true` | `false` stops those mails |
| `is_active` | `true` | `false` pauses the schedule; switched on again, it waits for its next time |

`PATCH /api/backup/schedules/:id` changes the settings it names and leaves the others.

`retention_count` counts the backups on the engine's disk. A copy in object storage stays
when its backup is deleted, by the schedule or by hand: give the bucket a lifecycle rule
that expires objects under `s3_prefix` after as long as you want them.

A `cron` line with an API key does not work, and the refusal is by design:
`/api/backup` takes an instance admin's signed-in session only, so a key — even
one scoped `*` — is answered `403`; and creating a backup is a
configuration change, which needs a recent second-factor step-up (ADR 0006,
`middleware/config-routes.ts`). If you need the dump outside the engine's
control, run `pg_dump` from `cron` yourself with the backup role below
(§ 4 Scenario B covers restoring it).

Verify weekly that files exist, are non-zero, and decompress cleanly:

```sh
for f in "$BACKUP_DIR"/*.sql.gz; do
  gzip -t "$f" || echo "CORRUPT: $f"
done
```

#### The backup role — required on a hardened install

The native installer creates this role, `zveltio_backup`, and names it in `.env`
(`BACKUP_DB_USER`, `BACKUP_DB_PASSWORD`). An install made up to `3.0.0-beta.152` has
neither, and **every backup it takes fails**. A new `update.sh` adds both, but the one
on such an install does not replace itself: fetch it once, as
[Updating](installation.md#updating) shows, then update. Check with
`grep BACKUP_DB_USER /opt/zveltio/.env`, and take one backup by hand.

**If you ran `scripts/bootstrap-db-role.sh` yourself (as
[`deployment-k8s.md`](deployment-k8s.md) recommends), `pg_dump` as the engine's role will fail.** Not eventually, and not
only once you have data: it fails on a freshly migrated database with no
collections at all, because `zv_edge_function_logs` ships with
`FORCE ROW LEVEL SECURITY`.

That is Postgres working correctly. `FORCE ROW LEVEL SECURITY` binds the table's
owner as well as everyone else, and `pg_dump` refuses to dump a table whose rows
it cannot prove are complete:

```
pg_dump: error: query failed: ERROR:  query would be affected by row-level
security policy for table "zv_edge_function_logs"
HINT:  To disable the policy for the table's owner, use
       ALTER TABLE NO FORCE ROW LEVEL SECURITY.
```

**Do not follow that hint.** It is correct advice for Postgres in general and
wrong here: the statement removes the boundary between tenants on that table. It
would fix your backups by switching off the thing the backups exist to protect.

**Do not add `--enable-row-security` either.** pg_dump would then dump only the
rows the role can see — with no tenant context, none (the default tenant's, if
you opted out with `ZVELTIO_FAIL_CLOSED_TENANT=0`). You would get a backup that
succeeds and silently contains none of your tenants, or none but the default. A backup that lies is worse than one that
fails.

Back up as a role that RLS does not bind, kept separate from the engine's role
and used for nothing else. `bootstrap-db-role.sh` creates it when you ask:

```sh
ZVELTIO_BACKUP_PASSWORD='<strong password>' \
  ./scripts/bootstrap-db-role.sh zveltio zveltio_app '<engine password>'
```

Without that variable the script skips the role and says so — nobody gets a
privileged credential by accident, and an install that never backs up says why.

By hand, if the database already exists:

```sh
psql -U postgres -d zveltio -c \
  "CREATE ROLE zveltio_backup LOGIN PASSWORD '<strong password>' \
     NOSUPERUSER BYPASSRLS NOCREATEDB NOCREATEROLE;"
psql -U postgres -d zveltio -c "GRANT pg_read_all_data TO zveltio_backup;"
```

**Both lines are needed and the failure in between is misleading.** `BYPASSRLS`
alone lifts the policies, but the role still owns nothing and holds no SELECT
grant, so `pg_dump` answers `permission denied for table` — a different error
that looks like a different problem. Measured, both ways.

Then point the dump at it — `PGUSER=zveltio_backup` for a cron `pg_dump`, or
`BACKUP_DB_USER` / `BACKUP_DB_PASSWORD` if you drive backups through the engine.

This role can read every row in the database, so treat its password like the
engine's: separate secret, no interactive login, and nothing else uses it. That
is the trade — a backup by definition must read what RLS hides, so somebody has
to hold that right. Giving it to a role that only ever runs `pg_dump` is
narrower than giving it back to the engine.

**Check that your backups actually work**, rather than that files appear:

```sh
zcat "$BACKUP_DIR"/<latest>.sql.gz | grep -c '^COPY public.zv_'
```

A dump that stopped at the first RLS-protected table still produces a valid
gzip file — `gzip -t` above passes on it. Counting the `COPY` blocks is what
tells you the dump reached the end.

### 3.2 T2 — Point-in-time recovery (PITR)

Requires Postgres WAL archiving. Configure once in `postgresql.conf`:

```conf
wal_level = replica
archive_mode = on
archive_command = 'test ! -f /var/lib/postgresql/wal-archive/%f && cp %p /var/lib/postgresql/wal-archive/%f'
archive_timeout = 300       # force segment switch every 5 min → RPO cap
```

Then take a base backup weekly, as a role with `REPLICATION`:

```sh
pg_basebackup -D /var/backups/zveltio/base-$(date +%F) -F t -X stream -z -P
```

It writes `base.tar.gz` and `pg_wal.tar.gz` into that directory. Keep the WAL
files at least as far back as the oldest base backup you keep.

The engine can hold the archive's path and named restore points, and answer the
recovery steps filled in with both. It does not archive or restore anything
itself. In Studio they are under *Backup*, *Restore points*. The routes are for
an instance administrator's session with the configuration step-up open, not for
an API key (§ 3.1):

```
PATCH /api/backup/pitr/config          { "is_enabled": true, "wal_archive_path": "/var/lib/postgresql/wal-archive", "retention_days": 14 }
POST  /api/backup/pitr/restore-points  { "name": "before the import" }
POST  /api/backup/pitr/restore         { "restore_point_id": "…" }  or  { "target_time": "2026-05-18T03:14:00Z" }
```

### 3.3 T3 — Proxmox Backup Server

An install inside an LXC container is backed up whole by a Proxmox backup job
in `snapshot` mode. The snapshot catches Postgres as a power cut would: at the
next start it replays its WAL and loses no committed write, as long as the
database and its WAL are on the same container disk (the default). What can be
lost is what was written after the last snapshot, so the interval of the job is
the RPO.

---

## 4. Restore procedures

Each scenario assumes the operator is on the target host and has shell
access. Replace `$ZVELTIO_DB`, `$ZVELTIO_USER`, etc. with your values. Where
PostgreSQL runs on the same host, `-U postgres` is refused to any other system
user (peer authentication): write `sudo -u postgres psql …` instead.

### Scenario A — Engine binary lost (no data loss)

```sh
curl -fsSL https://get.zveltio.com/install.sh | bash
systemctl restart zveltio
```

The engine is stateless; reinstalling restores `/api/health` in under 30 s.

> **Upgrades (binary swap on a live DB).** Replacing the engine binary with a
> newer release runs that release's pending migrations against your existing
> data on first boot. This path is guarded in CI by the **`upgrade-path`**
> workflow (`.github/workflows/upgrade-path.yml`): it boots the latest published
> release, seeds data + a user through the API, then boots HEAD against the same
> database and asserts the data reads back byte-for-byte, the auth session still
> works, and `/api/health` is green. It also fails the build if any
> already-released migration is renamed, renumbered, or deleted (the reverse
> guard). If an upgrade ever misbehaves in production, take a T1 dump first
> (§ 3.1). Swapping the prior binary back in is NOT enough on its own once the
> new release has migrated: at boot the engine refuses to start when the
> database records a migration numbered above the newest one it ships
> ("Database schema is newer than this engine version"). Either roll the schema
> back first with `zveltio rollback --to <schema version>`, the number of the
> newest migration the old release ships and not the release's own number (only
> for migrations that carry a `-- DOWN` section), or restore a dump taken on the old version (§ 3.1),
> then start the prior binary.

### Scenario B — Restore from `pg_dump` (T1)

```sh
systemctl stop zveltio
# The archive creates every table, so it goes into an empty database. The damaged
# one is kept aside until the restored one is checked.
psql -U postgres -c "ALTER DATABASE \"$ZVELTIO_DB\" RENAME TO \"${ZVELTIO_DB}_damaged\""
createdb -U postgres -O "$ZVELTIO_USER" "$ZVELTIO_DB"
gunzip -c backup-2026-05-18T03-00-00Z.sql.gz | psql -v ON_ERROR_STOP=1 -U postgres -d "$ZVELTIO_DB"
systemctl start zveltio
curl -sf http://localhost:3000/api/health || { echo "engine unhealthy"; exit 1; }
```

With Docker, run the same through the `db` service, whose superuser is
`POSTGRES_USER`: [deployment.md](deployment.md#restore-from-backup). On a
hardened install run `scripts/bootstrap-db-role.sh` before the engine starts: the
grants and settings of the database itself are not in the archive.

Smoke-check (§ 5) before declaring complete, then drop the damaged database.

**Restoring onto a NEW server.** The engine's roles (`zveltio_rls` and
`zveltio_audit_purge`; a backup taken before migration 136 also names
`zveltio_worker` and `zveltio_flow_reader`, and one before migration 152
`zveltio_ext` and one per extension, and creates them itself)
belong to the *cluster*, so `pg_dump` does not carry them — but it does carry
every `GRANT` that names them. Replayed onto a server where they do not exist,
each of those statements fails with `role "zveltio_rls" does not exist` and
that grant is gone: the engine recreates the roles at boot but cannot recreate
what migrations granted them one object at a time (the revision view, the media
quota function, default privileges, the narrow roles' schema access). Only the
dump has that list. So the roles have to exist **before** it is replayed — and
the built-in backup's archive creates them itself, first:

```sh
# On the new server: create the role the engine logs in as (scripts/bootstrap-db-role.sh
# on a hardened install), then the database, then one restore:
createdb -U postgres "$ZVELTIO_DB"
gunzip -c backup-2026-05-18T03-00-00Z.sql.gz | psql -v ON_ERROR_STOP=1 -U postgres -d "$ZVELTIO_DB"
```

`ON_ERROR_STOP=1` is the point: a missing role stops the restore instead of
scrolling past. The archive creates only the engine's `NOLOGIN` roles: the role
the engine logs in as, and any role of your own that holds grants in the
database, must exist before the restore, or it stops at the first statement
that names one. Creating the roles needs `CREATEROLE` (and a superuser for the
`BYPASSRLS` ones, `zveltio_ext_bypass` and `zveltio_extb_*`, which only a
backup from before migration 152 names). Onto a cluster that already has them the
same command creates nothing. The engine makes the roles' memberships when it
boots.

**A dump of your own** (`pg_dump` from cron, a managed-Postgres snapshot
export) carries no roles. Take `pg_dumpall --roles-only` beside it (add
`--no-role-passwords` if you are not a superuser) and restore that first:

```sh
psql -U postgres -f roles-2026-05-18.sql            # one error is expected: role "postgres" already exists
createdb -U postgres "$ZVELTIO_DB"
gunzip -c my-dump.sql.gz | psql -v ON_ERROR_STOP=1 -U postgres -d "$ZVELTIO_DB"
```

On a hardened install, run `scripts/bootstrap-db-role.sh` afterwards as on any
new server — it sets the engine role's password (lost with
`--no-role-passwords`), the database owner and the parameter grants — then
start the engine.

**No roles at all** (a dump of your own taken without them, or a built-in
backup from before ADR 0047)? Create the database, restore without
`ON_ERROR_STOP` and start the engine. It sees that the grants did not survive, creates its roles, and refuses
to start:

```
[tenant-rls] This database was restored without the engine's database roles: …
```

The roles exist now, so drop the database, restore the dump again into an empty
one, and start the engine. In that second restore, errors naming a role that
starts with `zveltio_ext` or `zveltio_wrk_` are expected: those are the retired
extension roles (migrations 136 and 152), which nothing uses. An error naming
any other `zveltio_` role means the restore is incomplete.

How the engine knows: migration 121 adds a function that does nothing; at boot
each of the three roles above is granted EXECUTE on it and named in its comment.
The dump carries both, so a named role without that grant is one whose grants
did not survive the restore. If the engine cannot create roles at all, create
them as `scripts/bootstrap-db-role.sh` does and restore again. A dump taken before
migration 121 carries no marker and the engine cannot tell: do not skip the
roles step.

`scripts/dr-drill.sh` rehearses the built-in backup onto a new server when
`DRILL_NEW_CLUSTER` points at a second, role-less cluster (§ 7), and fails
unless every grant the engine's roles hold there is the source's.

### Scenario B2 — The whole server is lost (native install)

A backup holds the database only. To rebuild a server, three things must be
somewhere else than on it:

| What | Where it is | Keep it |
| --- | --- | --- |
| Files and backups | `/opt/zveltio/storage` (the backups are in `.backups` inside it) | on another machine, copied after each nightly backup |
| Extensions | `/opt/zveltio/extensions` | with the files |
| Keys and settings | `/opt/zveltio/.env`, and the version in `/opt/zveltio/.version` | **apart from the other two**: with both, a thief reads the encrypted fields |

`offsite-backup.sh` copies the first two every day, encrypted, to any S3-compatible bucket. Take
one backup in Studio first, then as root:

```sh
bash /opt/zveltio/offsite-backup.sh setup    # asks for the bucket and its key, makes the first copy
bash /opt/zveltio/offsite-backup.sh status   # the copies, and the next run
```

- **Keep the password it prints**, together with `.env`, apart from both the server and the
  bucket (a password manager). Without it nobody can open the copy.
- It runs at 03:30, after the daily backup of 02:00 (a new instance has that schedule), and keeps
  7 daily, 5 weekly and 12 monthly copies. It uses [restic](https://restic.net), so only what
  changed is sent.
- **A run fails when the newest whole database backup is older than 26 hours**, so a daily backup
  that stopped is noticed here too. A failure is mailed to the addresses of the backup schedules,
  through the mail server in Settings. `setup` sends a test mail. No mail goes out while the
  database or the whole server is down: watch the server itself from elsewhere.
- **The server's key can delete the copies.** Turn on versioning or object lock for the bucket, so
  that whoever takes over the server cannot also remove them.
- Files kept in an S3 bucket (`STORAGE_DRIVER=s3`, or set in Studio) are not in this copy: that
  bucket needs versioning or a copy of its own. With SeaweedFS on this server, `setup` refuses.
- A server installed before the script existed:
  `curl -fsSL https://raw.githubusercontent.com/zveltio-devs/zveltio/master/install/offsite-backup.sh -o /opt/zveltio/offsite-backup.sh`.
  The mail on failure needs an engine that knows `zveltio backup-alert`.

**Get the copy back** on the new server, as root, then put your `.env` in `/root/copy` too:

```sh
curl -fsSL https://raw.githubusercontent.com/zveltio-devs/zveltio/master/install/offsite-backup.sh -o /root/offsite-backup.sh
bash /root/offsite-backup.sh restore /root/copy    # asks for the bucket, its key and the password
```

**On the new server**, a clean Ubuntu or Debian, as root, with the copies in
`/root/copy` (`storage/`, `extensions/`, `.version`, `.env`):

```sh
# 1. The old keys first: the installer keeps the ones it finds.
install -d -m 0755 /opt/zveltio
install -m 0600 /root/copy/.env /opt/zveltio/.env

# 2. The same version. It asks for an administrator: any address and password
#    do, since the database it goes into is replaced below.
curl -fsSL https://get.zveltio.com/install.sh | bash -s -- --mode native --version "$(cat /root/copy/.version)"

# 3. The database, into an empty one.
systemctl stop zveltio
cd /tmp
sudo -u postgres psql -c 'ALTER DATABASE zveltio RENAME TO zveltio_empty'
sudo -u postgres createdb -O zveltio zveltio
ARCHIVE=$(ls -t /root/copy/storage/.backups/*.sql.gz | head -1)   # the newest, or the one you choose
gunzip -c "$ARCHIVE" | sudo -u postgres psql -q -v ON_ERROR_STOP=1 -d zveltio

# 4. Files and extensions.
cp -a /root/copy/storage/. /opt/zveltio/storage/
cp -a /root/copy/extensions/. /opt/zveltio/extensions/
chown -R zveltio:zveltio /opt/zveltio/storage /opt/zveltio/extensions

# 5. Start, run § 5, take a backup, then drop the empty database.
#    Last, set the copy off the server up again (offsite-backup.sh setup).
systemctl start zveltio
sudo -u postgres dropdb zveltio_empty
```

- **Everyone signs in again**: sessions live in Valkey, which is not copied. Passwords,
  authenticator apps and API keys keep working, because the keys in `.env` are the old ones.
- **Keep the domain.** Passkeys belong to the name of the site, not to the server. Point the
  DNS name at the new address before step 2, or Caddy cannot get its certificate.
- The installer gives the database and Valkey new passwords and writes them in `.env`. That is
  expected.
- **A restored copy acts like the original.** It sends scheduled mail, calls webhooks and runs
  the extensions' jobs. For a rehearsal while the first server still runs, cut the copy's way
  out before step 5, and delete the rule only if the copy becomes the server:

  ```sh
  iptables -I OUTPUT -m owner --uid-owner zveltio ! -o lo -j REJECT
  ip6tables -I OUTPUT -m owner --uid-owner zveltio ! -o lo -j REJECT
  ```

### Scenario C — PITR to a specific timestamp (T2)

1. Stop the engine: `systemctl stop zveltio`
2. Stop Postgres: `systemctl stop postgresql`
3. Move corrupt cluster aside: `mv $PGDATA $PGDATA.corrupt`
4. Unpack the newest base backup taken before the target, into an empty
   `$PGDATA` of mode `0700` owned by `postgres`:
   `tar xzf base-2026-05-15/base.tar.gz -C $PGDATA` and
   `tar xzf base-2026-05-15/pg_wal.tar.gz -C $PGDATA/pg_wal`
5. Create `$PGDATA/recovery.signal` and add to `postgresql.conf`:
   ```conf
   restore_command = 'cp /var/lib/postgresql/wal-archive/%f %p'
   recovery_target_time = '2026-05-18 03:14:00 UTC'
   recovery_target_action = 'promote'
   ```
6. Start Postgres: it replays WAL up to the target, then accepts writes.
7. Take the three settings out of `postgresql.conf`.
8. Start the engine, run smoke tests (§ 5).

### Scenario D — Restore LXC from PBS (T3)

In the Proxmox UI: select the snapshot → Restore → new VMID.
After boot, network up:

```sh
# Inside the restored container
systemctl status zveltio postgres valkey   # all should be running
curl -sf http://localhost:3000/api/health
```

The engine loads every enabled extension when it starts. Studio's Marketplace
page shows the reason for one that did not load; remove the cause, then
`systemctl restart zveltio`.

### Scenario E — File storage lost

Local storage (`STORAGE_LOCAL_DIR`): restore from rsync mirror or PBS snapshot
(included by default in T3).

S3 storage: enable versioning + replication on the bucket *before* the
incident. After the incident, list and recover deleted objects with
`aws s3api list-object-versions`. Zveltio's `zv_media` table contains the
canonical filename → record mapping; if the bucket is restored verbatim,
no DB changes are needed.

### Scenario F — Lost encryption keys

There is no recovery path. If `FIELD_ENCRYPTION_KEY` is lost:

1. The DB is intact but encrypted columns are unreadable ciphertext.
2. New writes work, but old encrypted data is gone.
3. File a post-mortem; review key-storage policy.

`BETTER_AUTH_SECRET` loss invalidates sessions but data is intact — users
re-sign-in. API keys hashed with the old secret become unverifiable; rotate
them via Studio's "API Keys" page after restoring access via admin password.

---

## 5. Smoke checks after any restore

Before declaring an outage resolved, verify in this order:

```sh
# 1. Engine reports healthy
curl -sf http://localhost:3000/api/health | jq .status   # → "ok"

# 2. Database connectivity + row count sanity
psql -U "$ZVELTIO_USER" -d "$ZVELTIO_DB" -c "SELECT count(*) FROM zvd_collections;"

# 3. Admin can sign in
curl -sf -c /tmp/smoke.jar -X POST http://localhost:3000/api/auth/sign-in/email \
  -H "Content-Type: application/json" \
  -d '{"email":"admin@example.com","password":"…"}' | jq .user.email

# 4. The extensions that were enabled are running
curl -sf -b /tmp/smoke.jar http://localhost:3000/api/extensions | jq .extensions
rm /tmp/smoke.jar

# 5. Realtime: open Studio, create+update a record, see the event
```

If any of these fails, do NOT mark the restore complete. Roll back to the
last known-good snapshot and root-cause before retrying.

---

## 6. Quarterly drill

We run this checklist every 90 days against a non-prod environment, and the
result is logged in `docs/dr-drills/<date>.md`.

- [ ] Spin up a fresh LXC from the most recent PBS snapshot
- [ ] Run § 5 smoke checks against the restored host
- [ ] Restore a single `pg_dump` from § 3.1 onto a scratch DB
- [ ] Perform a PITR (§ 3.2) to a known-good timestamp; verify a row that
      existed at T-30min is present and a row from T-10min is absent
- [ ] Rotate `BETTER_AUTH_SECRET` and verify only-old-token-invalidation
- [ ] Time each scenario end-to-end; record against RPO/RTO targets in § 1

A scripted helper for the first three steps lives at
`scripts/dr-drill.sh` — see § 7.

---

## 7. Drill automation

The script `scripts/dr-drill.sh` automates the parts that can be automated.
It expects a fresh test host with `bun`, `psql`, and `pg_dump` installed,
and refuses to run if `$ZVELTIO_ENV != "drill"` to prevent operator error.

Output is a markdown report at `docs/dr-drills/drill-<timestamp>.md` with
pass/fail per scenario and measured wall-clock times.

Set `DRILL_NEW_CLUSTER` to a `postgresql://` URL of the maintenance database of
a second cluster that has none of the engine's roles, and the drill also takes a
built-in backup (`POST /api/backup`, as `DRILL_ADMIN_EMAIL`) and restores it
there the way § 4 Scenario B says — one command, `ON_ERROR_STOP=1`, no roles
step — then compares every grant the engine's roles hold with the source's,
checks the restore marker the engine checks at boot, and reads `zvv__revisions`
as `zveltio_rls`. It drops the roles it created there afterwards, so the cluster
stays role-less for the next run. The weekly CI run
(`.github/workflows/dr-smoke.yml`) does.
