# Coming from Supabase

What you know by another name, what works differently, and how to bring a project over. If you have not run Zveltio yet, the
[quick start](./quick-start.md) takes ten minutes.

## The same thing, by another name

| Supabase | Zveltio |
|---|---|
| A table, made by a SQL migration | A **collection**: made in Studio, through the API, or as a file in `schema/`. It is a PostgreSQL table (`zvd_<name>`), with ids, dates, search and history already there |
| `supabase start` | [`zveltio local`](../engine/cli.md#zveltio-local) |
| `supabase db pull`, `db diff`, `db push` | [`zveltio schema pull`, `diff`, `apply`](../engine/cli.md#zveltio-schema-pull--diff--apply--validate): files of data, not SQL |
| `supabase gen types typescript` | `zveltio generate-types` |
| `supabase functions serve`, `deploy` | [`zveltio functions dev`, `deploy`](../engine/cli.md#zveltio-functions) |
| Row level security policies | **Role permissions** (who may read, create, update, delete), **row rules** (`created_by` equals `user_id`) and **column permissions**. PostgreSQL enforces them there too; you write no policy |
| The `anon` role | The role `public`: grant it `read`. It never writes through the data API; a form without an account posts to a public edge function |
| The `authenticated` role | The role `member`, which every account has, and any role you add |
| The `service_role` key | An [API key](../engine/authentication.md) with the scopes you give it. Keep it on your server |
| `supabase.rpc()` | `client.rpc()`, for the functions the instance allows; or an [edge function](../engine/cli.md#zveltio-functions) |
| Database webhooks, `pg_cron` | [Webhooks](../engine/webhooks.md) and [flows](../engine/flows.md) |
| Storage buckets and their policies | Folders, and files that follow the rights of the record they belong to |

## The same call

```typescript
// Supabase
const { data, error } = await supabase.from('orders').select('number, customer(name)').eq('status', 'open').limit(20);

// Zveltio
const { records } = await client.collection('orders').list({
  fields: ['number', 'customer.name'],
  expand: ['customer'],
  filter: { status: 'open' },
  limit: 20,
});
```

| Supabase | Zveltio (`const orders = client.collection('orders')`) |
|---|---|
| `.select().eq('id', id).single()` | `orders.get(id)` |
| `.insert(row)`, `.insert(rows)` | `orders.create(row)`, `orders.createMany(rows)` |
| `.update(values).eq('id', id)` | `orders.update(id, values)` |
| `.upsert(row, { onConflict: 'code' })` | `orders.upsert(row, { on: 'code' })` |
| Several tables in one transaction, by a SQL function | `client.batch([…])`: all of it, or nothing |
| `.delete().eq('id', id)` | `orders.delete(id)` |
| `.or('status.eq.open,total.gt.100')` | `filter: { _or: [{ status: 'open' }, { total: { gt: 100 } }] }` |
| `customers!inner(city)` with `.eq('customers.city', 'Cluj')` | `filter: { 'customer.city': 'Cluj' }` |
| `customers.select('*, orders(*)')` | `customers.list({ expand: ['orders'] })`: the 100 newest of each, and `orders_more` when there are others |
| `.textSearch('body', 'word')` | `search: 'word'`, without an index to make |
| A SQL function with `<=>` for a `vector` | `filter: { embedding: { near: { vector } } }`, with `blend` to rank by the words too |
| `auth.signInWithPassword()`, `signUp()`, `signOut()`, `getUser()` | `auth.login()`, `signup()`, `logout()`, `me()` |
| `storage.from('b').upload(path, file)`, `createSignedUrl()` | `storage.upload(file, folderId)`, `storage.signedUrl(id)` |
| `channel().on('postgres_changes', …)` | `new ZveltioRealtime(url).subscribe('orders', …)` |

A refused call **throws**, with the reason in `message`; there is no `{ error }` to forget. The rest is in the
[SDK reference](../engine/sdk.md).

## What works differently

- **Nothing is open by accident.** A new account may do nothing until a role gives it something, and there is no table that someone
  forgot to switch policies on for. People you add to a [tenant](./multi-tenancy.md) as members may use its collections, unless you
  take that away.
- **The browser never sends SQL, and there is no GraphQL.** SQL stays in saved queries and database functions, which an
  administrator writes.
- **One instance can hold many customers.** [Tenants](./multi-tenancy.md) are part of the engine, in a tree when you need it.
- **You run it.** The engine, PostgreSQL and Valkey, on one server, with [backup and restore](./disaster-recovery.md) included.
  There is no hosted Zveltio.
- **What is not here:** an S3-compatible address for your files, sign-in by SMS, anonymous accounts, and an index for vectors
  (the search is exact).

## Bring a project over

[`zveltio adopt`](../engine/cli.md#zveltio-adopt) reads your Supabase database and never writes to it. It needs the connection string
of the database, and on the Zveltio side the `developer/byod` extension, which remembers which record became which.

```bash
export ZVELTIO_ADOPT_SOURCE='postgres://postgres:…@db.….supabase.co:5432/postgres'
zveltio login --url https://app.example.com
zveltio install developer/byod

zveltio adopt plan      # writes ./adopt: collections as files, and a report
zveltio adopt schema    # makes the collections
zveltio adopt users     # accounts, with their password hashes: people keep their passwords
zveltio adopt data      # the rows
zveltio adopt files --files ./downloaded-buckets   # the bytes, from a folder or an s3:// address
zveltio adopt sync      # what changed since; run it until the day you move
```

Each step may be run again. **Read the report of `plan` first:** it lists your policies, triggers, functions and views, which are not
translated. A policy such as `auth.uid() = user_id` becomes a row rule; a trigger usually becomes a flow, a validation rule or an edge
function. Sign-in providers need their keys set in Zveltio, and people signed in at the time sign in once more.
