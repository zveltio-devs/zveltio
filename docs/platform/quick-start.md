# Quick start

From nothing to a page of your own, with accounts, where each person sees only their own tasks. It takes about ten minutes and
needs [Docker](https://docs.docker.com/get-docker/) and [Bun](https://bun.sh). No SQL, and nothing to write on the server.

Every command and file on this page is run by our CI on each change, and the page it makes is used in a browser.

## 1. Start an instance

```bash
mkdir todo && cd todo
bun add @zveltio/sdk
bun add -d @zveltio/cli
bunx zveltio local
```

This starts PostgreSQL, Valkey and the engine on your machine, makes an administrator, and prints how to sign in to Studio at
`http://localhost:3000/admin`. The first time it also downloads the images.

## 2. Describe the data

You can build a collection in Studio by hand. Here it is as a file, which you can keep in git. First bring over what the instance
already has:

```bash
bunx zveltio schema pull
```

Then add a collection,

```json schema/collections/tasks.json
{
  "name": "tasks",
  "fields": [
    { "name": "title", "type": "text", "required": true },
    { "name": "done", "type": "boolean" }
  ],
  "rowRules": [{ "role": "*", "field": "created_by", "op": "eq", "value": "user_id" }]
}
```

and say who may use it. Every account has the role `member`, which may do nothing until you say so:

```json schema/roles.json
{
  "roles": [
    {
      "name": "member",
      "permissions": [{ "resource": "tasks", "actions": ["read", "create", "update", "delete"] }]
    }
  ]
}
```

The role opens the collection, and the row rule narrows it: everyone sees and changes only the records they made. The engine holds
both on every way in, and so does the database, so there is no query to get wrong.

New accounts are off until you ask for them. Turn them on for this instance, and bring it to what the files say:

```bash
echo 'ZVELTIO_REGISTRATION_ENABLED=1' >> .zveltio/.env
bunx zveltio local
```

`tasks` now has a REST API, live updates, history, and a table in Studio.

## 3. Write the page

```html index.html
<!doctype html>
<title>Tasks</title>
<form id="account">
  <input name="email" type="email" placeholder="E-mail" required />
  <input name="password" type="password" placeholder="Password" minlength="8" required />
  <button value="login">Sign in</button>
  <button value="signup">Create an account</button>
</form>
<main hidden>
  <form id="add"><input name="title" placeholder="What is to be done?" required /></form>
  <ul></ul>
  <button id="leave">Sign out</button>
</main>
<p role="alert"></p>
<script type="module" src="./app.ts"></script>
```

```ts app.ts
import { createZveltioClient } from '@zveltio/sdk';

interface Task {
  id: string;
  title: string;
  done: boolean | null;
}

const zveltio = createZveltioClient<{ tasks: Task }>({ baseUrl: 'http://localhost:3000' });
const tasks = zveltio.collection('tasks');

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const account = $<HTMLFormElement>('#account');
const add = $<HTMLFormElement>('#add');

async function show() {
  const signedIn = Boolean(await zveltio.auth.session());
  account.hidden = signedIn;
  $('main').hidden = !signedIn;
  if (!signedIn) return;
  const { records } = await tasks.list({ sort: 'created_at' });
  $('ul').replaceChildren(
    ...records.map((task) => {
      const item = document.createElement('li');
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = task.done === true;
      box.onchange = () => run(() => tasks.update(task.id, { done: box.checked }));
      item.append(box, ` ${task.title}`);
      return item;
    }),
  );
}

/** Does something, then shows what the engine holds, or why it refused. */
async function run(work: () => Promise<unknown>) {
  $('[role=alert]').textContent = '';
  try {
    await work();
    await show();
  } catch (error) {
    $('[role=alert]').textContent = (error as Error).message;
  }
}

account.onsubmit = (event) => {
  event.preventDefault();
  const { email, password } = Object.fromEntries(new FormData(account)) as Record<string, string>;
  const wants = (event.submitter as HTMLButtonElement).value;
  run(() =>
    wants === 'signup'
      ? zveltio.auth.signup(email, password, email)
      : zveltio.auth.login(email, password),
  );
};

add.onsubmit = (event) => {
  event.preventDefault();
  const title = String(new FormData(add).get('title'));
  add.reset();
  run(() => tasks.create({ title }));
};

$('#leave').onclick = () => run(() => zveltio.auth.logout());

run(async () => {});
```

## 4. Open it

```bash
bun index.html --port=5173
```

Open `http://localhost:5173`, create an account and add a task. Sign out and make a second account: its list is empty. Then look at
`tasks` in Studio, where the administrator sees them all.

The page may be served from any of the usual development ports (5173, 3001, 4200, 4321, 8080). For another one, put
`CORS_ORIGINS=http://localhost:<port>` in `.zveltio/.env` and run `bunx zveltio local` again.

## Where to go next

- **Types from your schema:** `bunx zveltio generate types` writes the interface above for you.
- **React or Vue:** [`@zveltio/react` and `@zveltio/vue`](../engine/sdk.md).
- **Queries, relations, search:** [API reference](../engine/api-reference.md).
- **Code of your own on the server:** [`zveltio functions`](../engine/cli.md#zveltio-functions), and [flows](../engine/flows.md).
- **A business stack instead of a backend:** [extensions](../extensions/overview.md).
- **On a server:** [installation](./installation.md). The same files go there with `zveltio schema apply --url https://…`.
- **You know Supabase:** [coming from Supabase](./coming-from-supabase.md).
