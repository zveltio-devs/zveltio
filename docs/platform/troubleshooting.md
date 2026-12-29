# Troubleshooting

Common issues and solutions for Zveltio.

## Installation Issues

### Docker services won't start

> **Error:** Container fails to start or exits immediately

```bash
# Check container logs
docker compose logs engine

# Check if ports are already in use
sudo ss -ltnp | grep ':3000'
```

### Bun not found

> **Error:** `bun: command not found`

```bash
# Install Bun
curl -fsSL https://bun.sh/install | bash

# Verify installation
bun --version
```

## Database Issues

### Database connection refused

> **Error:** `connect ECONNREFUSED 127.0.0.1:5432`

```bash
# Check if PostgreSQL is running
docker compose ps db

# Start the database
docker compose up -d db

# Check database logs
docker compose logs db
```

### Connection pool exhausted

> **Warning:** Remaining connection slots are reserved

```bash
# Check active connections
docker compose exec db psql -U zveltio -d zveltio -c "SELECT count(*) FROM pg_stat_activity"
```

If connections are high, check for connection leaks in your application code. PgDog is configured by default to pool connections — ensure `DATABASE_URL` points to PgDog on port `6432`, not directly to PostgreSQL on `5432`.

## Authentication Issues

### Session expired

> **Warning:** Session token is invalid or expired

- Check that `BETTER_AUTH_SECRET` in `.env` is at least 32 characters long.
- Clear browser cookies and try again.
- Ensure the secret has not changed between restarts (changing it invalidates all sessions).
- Look at the `session_expiry_hours` setting: a session ends after that many hours without use, 168 unless it was set.

### Nobody can give the second factor

> 403 `second_factor_required`, and the passkey or authenticator is lost

Use a backup code, or ask an administrator to reset your factors in Studio, under Users. If
no administrator can sign in, set a new `RECOVERY_TOKEN` (32 characters or more; each works once), restart the
engine and clear the factors of one of them:

```bash
curl -X POST http://localhost:3000/api/permissions/bootstrap \
  -H "Authorization: Bearer $RECOVERY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"email": "admin@example.com", "clear_factors": true}'
```

They sign in with the password and add a new factor. Remove `RECOVERY_TOKEN` afterwards.

An administrator without a password adds it within five minutes of a sign-in link, a social
sign-in or single sign-on. As a last resort, turn the rule off in the database; the engine
follows within 30 seconds:

```sql
DELETE FROM zv_settings WHERE key = 'two_factor_enabled';
```

### The mail server is down and a second factor is mandatory

> 403 `address_not_confirmed`, or `second_factor_enrollment_required` with `first_factor: "confirm_address"`

A person whose address is not confirmed adds their first passkey or authenticator app only after they open
the link in the confirmation mail. While the mail server does not answer, no mail arrives; the engine's log
says `[auth] mail "…" not sent`. In order:

1. **Repair the mail server.** Studio, Settings, or `SMTP_HOST` and the rest in the
   [configuration](configuration.md#mail-server). Then the person asks for the mail again.
2. **Confirm one person by hand**: an administrator, in Studio under Users. Look at what the account holds,
   and call the person: it says the address is theirs. It is written in the audit log as `user.address_confirmed`.
3. **For everybody, for a while**: without a mail server set at all, nobody is asked to confirm an address first.

The first administrator is not stopped: an account made by `create-god`, or by the recovery token, is
confirmed from the start, and the instance owner adds a factor without a mail. With no
administrator left, see [above](#nobody-can-give-the-second-factor).

### Cannot create God user

> **Error:** Failed to create God user

```bash
# Make sure database is running
docker compose up -d db pooler

# Run migrations first (`zveltio migrate` on a native install)
docker compose run --rm engine migrate

# Then create God user; the password is read from standard input
printf '%s' "$PASSWORD" | docker compose run -T --rm engine create-god --email you@example.com
```

### Permission denied errors

> **Error:** Forbidden - insufficient permissions

```bash
# Check user role in database
docker compose exec db psql -U zveltio -d zveltio \
  -c 'SELECT id, email, role FROM "user"'

# Update user role to god if needed
docker compose exec db psql -U zveltio -d zveltio \
  -c "UPDATE \"user\" SET role = 'god' WHERE email = 'admin@example.com'"
```

### Accounts that share an address in another case

> **Warning at boot:** `user_email_lower_key is not built: … belong to more than one account`
> — and `email_uniqueness` failing in `GET /api/health/deep`.

Migration 048 makes an address unique whatever its case (`Ana@x.ro` is
`ana@x.ro`). An install that already held two such accounts — usually one made
by an SSO, LDAP or SCIM login with the identity provider's spelling — cannot
build that index, so the migration skips it and the engine keeps running. Until
it is built, another account can still be created next to an existing one in a
different case.

Which account is the real one is your decision. The engine does not merge
identities: guessing wrong hands one person's account to another.

Until they are merged, a lookup by address (sign-in, password reset, magic link,
the admin routes) takes the account stored in exactly the spelling looked up —
for sign-in that is the all-lowercase one, since better-auth lowercases what is
typed. When no twin holds that exact spelling, the address matches no account
and the engine logs `matches several accounts in another case and none exactly`.
A row rule on `user_email` compares without case, so until then each twin also
sees the rows that rule grants the other.

```sql
-- 1. The twins, oldest first in each group.
SELECT lower(email) AS address, id, email, "createdAt",
       (SELECT count(*) FROM session s WHERE s."userId" = u.id) AS sessions
  FROM "user" u
 WHERE lower(email) IN (SELECT lower(email) FROM "user" GROUP BY 1 HAVING count(*) > 1)
 ORDER BY 1, "createdAt";
```

2. For each twin you are not keeping, move what it owns to the kept account if
   you need it, then delete it with `DELETE /api/users/<id>` (or from Studio),
   which also removes its permission grants.

```sql
-- 3. Build the index without blocking writes. If it fails, a twin is left:
--    DROP INDEX CONCURRENTLY user_email_lower_key; and go back to step 1.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS user_email_lower_key ON "user" (lower(email));
-- 4. Migration 089 left the twins in their spelling; the kept one in lower case.
UPDATE "user" SET email = lower(email) WHERE email <> lower(email);
```

The boot warning and the health check clear once the index is valid.

### Tenant isolation not re-applied at boot

> **Warning at boot:** `[tenant-rls] reconcile failed for zvd_<name>: …`
> — and `tenant_rls` failing in `GET /api/health/deep` (or `/api/health/tenant_rls`).

At every boot the engine re-applies tenant isolation and the collection
permission policies to every collection table. A table it cannot do that for is
listed with the database's error; the engine keeps serving. The table keeps the
policies it had before (they are replaced in one transaction), so rows do not
open up, but a rule or schema change since then is not enforced on it.

Fix the cause named in the error (most often a database that is missing an
engine function or role because a migration did not run, or was edited by hand),
then restart: the check turns healthy after a clean reconcile.

### Database rules not re-applied at boot

> **Warning at boot:** `[row-rules] <name>: could not apply — …`,
> `[column-guard] <name>: could not apply — …` or
> `[sealed-columns] <name>: could not apply — …`
> — and `db_rules` failing in `GET /api/health/deep` (or `/api/health/db_rules`).

Beside its own checks, the engine puts each collection's row rules (a policy),
column write rules (a trigger), sealed password columns and column read rules (a
masking view `zvv_<name>`) into the database, and re-applies them at every boot.
`detail.failed` lists each one it could not apply, as `step` (`row_rules`,
`column_guards`, `column_seals`) and `table`, with the database's error. The
engine keeps applying every rule itself, so requests are still checked; what is
missing is the database refusing raw SQL that bypasses the engine. After an
upgrade, a failure here can mean the layer was never applied on that table.

A column rule, row rule or field change re-applies these to the collection's
table.

Fix the cause named in the error, then restart: the check turns healthy after a
clean reconcile.

## Performance Issues

### Slow API responses

> **Symptom:** API requests take more than 1 second

1. Check database query performance via `EXPLAIN ANALYZE` on slow queries
2. Monitor Valkey cache hit rate (visible at `/metrics`)
3. Review Prometheus metrics at `/metrics`
4. Check disk I/O — SeaweedFS can become a bottleneck on spinning disks

### High memory usage

> **Symptom:** Engine uses more than 2GB RAM

```bash
# Check memory usage per container
docker stats

# Restart engine to clear memory
docker compose restart engine
```

If memory grows over time, check for large in-memory caches (Casbin rule cache, extension registry) or memory leaks in extensions.

## Deployment Issues

### SSL certificate errors

> **Error:** SSL certificate verification failed

```bash
# Check certificate expiration
openssl s_client -connect yourdomain.com:443 -showcerts
```

The certificate is the proxy's, not the engine's. Caddy renews its own; its log
says why it could not (`docker compose logs caddy`, or `journalctl -u caddy` on a
native install), most often a DNS record that points elsewhere or port 80 closed.

### Webhook delivery failures

> **Symptom:** Webhooks not reaching destination

1. Check webhook delivery logs in Studio under **Webhooks → Deliveries**
2. Verify destination server is reachable from the engine container
3. Check that the webhook secret matches on both sides
4. Review the webhook's `retry_attempts` (default 3, at most 10): a failed delivery retries with exponential backoff, then is listed in `GET /api/webhooks/dlq`; `POST /api/webhooks/dlq/replay` queues it again

### Worker extensions refused on a restricted platform

Worker (third-party) extensions run only on the extension runner, which in one
container needs the image started as root with `CHOWN`, `DAC_OVERRIDE`,
`FOWNER`, `SETPCAP`, `SETUID`, `SETGID` and `KILL`. Without them nothing runs
weaker; you read one of:

- **At start**, `[entrypoint] started as root without the capabilities the
  extension runner needs (…)` and the container exits (`docker run --cap-drop
  ALL …`). Add the capabilities (`--cap-add`, compose `cap_add`), or start the
  image as its own user (`--user 100:101`).
- **As `100:101` or any non-root user**, a worker extension's `loadError` reads
  `extension runner unreachable (no extension runner in this container: …)` and
  `/api/health/deep` reports `checks.extensions.detail.workersRefused`. Inline
  first-party extensions are unaffected. Give the engine a runner (compose
  `ext-runner`, Helm `extRunner.enabled`, or the root image above) to run them.
- **After a crash**, `[ext:<name> key=<key>] killed by the kernel: out of memory
  (oom_kill n -> m …)`: the extension's process hit the unit's `MemoryMax` or
  the container's memory limit; raise it.

## Getting Help

If you're still experiencing issues:

1. Check [GitHub Issues](https://github.com/zveltio-devs/zveltio/issues) for known problems
2. Search existing discussions for similar symptoms
3. Open a new issue with: Zveltio version, Docker logs (`docker compose logs`), and steps to reproduce
