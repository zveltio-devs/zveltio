# 📦 Zveltio SDK

Complete reference for all three Zveltio client packages.

---

## Table of Contents

- [Overview](#overview)
- [@zveltio/sdk — Base Client](#zveltiosdk--base-client)
- [@zveltio/react — React Hooks](#zveltioreact--react-hooks)
- [@zveltio/vue — Vue Composables](#zveltiovue--vue-composables)
- [Local-First & Offline Sync](#local-first--offline-sync)
- [Real-Time WebSocket](#real-time-websocket)

---

## Overview

| Package | Framework | Install |
|---------|-----------|---------|
| `@zveltio/sdk` | Vanilla JS / TypeScript / Svelte | `npm i @zveltio/sdk` |
| `@zveltio/react` | React 18+ | `npm i @zveltio/react` |
| `@zveltio/vue` | Vue 3.3+ | `npm i @zveltio/vue` |

`@zveltio/react` and `@zveltio/vue` depend on `@zveltio/sdk` as a direct dependency — you don't need to install the base package separately.

---

## @zveltio/sdk — Base Client

### Setup

```typescript
import { createZveltioClient } from '@zveltio/sdk';

const client = createZveltioClient({
  baseUrl: 'https://api.yourapp.com',
  apiKey: 'zvk_...', // optional — uses session cookie if omitted
});
```

### Configuration

```typescript
interface ZveltioClientConfig {
  baseUrl: string;             // Engine URL (no trailing slash)
  apiKey?: string;             // API key (X-API-Key header)
  sessionToken?: string;       // bearer mode: sent as Authorization: Bearer, cookies off
  onSessionToken?: (token: string | null) => void; // each issued token; null on logout
  onStepUpRequired?: (action: string) => Promise<string | null>; // 403 step_up_required: return a step-up token to retry once
  headers?: Record<string, string>; // Additional headers
  tenant?: () => string | null; // slug of the tenant to work in, asked on every call (X-Tenant-Slug); null: the address's
}
```

A native app (no cookie jar) uses bearer mode: give `onSessionToken` to persist the
token `auth.login` receives, and pass it back as `sessionToken` on the next launch.
`client.setSessionToken()` / `getSessionToken()` do the same at runtime. A browser
leaves both unset and keeps the httpOnly cookie.
The other clients (`createRpcClient`, `ZveltioRealtime`, `@zveltio/sdk/offline`)
take the same token as an `Authorization: Bearer <token>` header, with the token from
`client.getSessionToken()` (or through `getHeaders` for the RPC client). The token stays the same for the session's
lifetime, so a header set once does not go stale.

### Collection CRUD

```typescript
const posts = client.collection('posts');

// List with filters, sorting, pagination
const { records, pagination } = await posts.list({
  page: 1,
  limit: 20,
  sort: 'created_at',
  order: 'desc',
  search: 'zveltio',
  filter: {
    status: 'published',
    views: { gt: 100 },
    // Either of these; the conditions above still hold.
    _or: [{ featured: true }, { author: 'uuid-here' }],
    // A field of the record a relation points at, under that collection's own read rules.
    'category.name': 'News',
  },
});

// Get single record
const post = await posts.get('uuid-here');

// Create
const newPost = await posts.create({ title: 'Hello', status: 'draft' });

// Update (partial)
const updated = await posts.update('uuid', { status: 'published' });

// Delete
await posts.delete('uuid');

// Several at once, at most 500: all of them, or none
const { records: made } = await posts.createMany([{ title: 'A' }, { title: 'B' }]);
await posts.updateMany(made.map((p) => ({ id: p.id, status: 'published' })));
await posts.deleteMany(made.map((p) => p.id));

// Update the one with the same unique key, or create it; safe to send again
await posts.upsert({ slug: 'hello', title: 'Hello' }, { on: 'slug' });
await posts.upsertMany([{ slug: 'a', title: 'A' }, { slug: 'b', title: 'B' }], { on: 'slug' });

// Every post the filter finds, page after page; one written meanwhile makes none repeat
for await (const post of posts.all({ filter: { status: 'published' } })) index(post);
```

`list` takes `fields` (only these, and `id`), `expand` (relation fields whose
records come along, each as `<field>_expanded`; `customer.region` goes one level
further, and the name of a collection that points here brings its records) and `count: 'none'`, which leaves
`total` out and spares the count. `get(id, { fields, expand })` takes the first two.

#### Several collections at once

`client.batch` runs up to 100 writes in order and keeps all of them, or none:

```typescript
const { results } = await client.batch([
  { op: 'create', collection: 'orders', data: { number: 'A-17' }, as: 'order' },
  { op: 'create', collection: 'order_lines', data: { order: { $ref: 'order' }, qty: 2 } },
  { op: 'update', collection: 'carts', id: cart.id, data: { status: 'ordered' } },
]);
const orderId = results[0].record.id;
```

The first refused operation refuses the request; its `errors` say which one, as
`/operations/1/data/qty`. See the [API reference](./api-reference.md#post-apidata-several-collections-in-one-transaction).

#### Filter operators

| Operator | Example |
|----------|---------|
| Exact match | `{ status: 'active' }` |
| Not equal | `{ status: { neq: 'deleted' } }` |
| Greater than | `{ price: { gt: 100 } }` |
| Less than | `{ price: { lt: 500 } }` |
| Greater or equal | `{ age: { gte: 18 } }` |
| Less or equal | `{ age: { lte: 65 } }` |
| Contains | `{ name: { contains: 'john' } }` |
| Does not contain | `{ name: { not_contains: 'test' } }` |
| Starts / ends with | `{ sku: { starts_with: 'RO-' } }` |
| In array | `{ status: { in: ['active', 'pending'] } }` |
| Not in array | `{ status: { not_in: ['deleted'] } }` |
| Is null | `{ deleted_at: { null: true } }` |
| Is not null | `{ published_at: { not_null: true } }` |

### Auth

```typescript
// Sign in
await client.auth.login('user@example.com', 'password');

// Sign up
await client.auth.signup('user@example.com', 'password', 'Full Name');

// Sign out
await client.auth.logout();

// Get current session
const session = await client.auth.session();
// { user: { id, email, name, role }, session: { ... } }

// A client made with `apiKey`: the key it authenticates with (never the hash)
const key = await client.auth.apiKey();
// { id, name, key_prefix, scopes, tenant_id, expires_at, rls_bypass }

// With a provider or the organisation's own sign-in: send the person to `url`
const { url } = await client.auth.loginWithProvider('google', '/home');
const sso = await client.auth.loginWithSso(providerId, '/home');
const { providers } = await client.auth.providers(); // those installed extensions add

// By mail
await client.auth.sendLoginLink('user@example.com', '/home');
await client.auth.requestPasswordReset('user@example.com', '/new-password'); // ?token=…
await client.auth.resetPassword(token, newPassword);
await client.auth.sendVerificationEmail(user.email, '/account'); // the signed-in person's own address
await client.auth.changePassword(currentPassword, newPassword);

// Invitations: what one says, then the account; the person signs in afterwards
const { email } = await client.auth.invitation(token);
await client.auth.acceptInvitation({ token, password });

// The own account
const { user } = await client.auth.me(); // with `roles`
await client.auth.updateMe({ name: 'New name' });
const everything = await client.auth.exportMe();
await client.auth.deleteMe(password);
```

#### Second factor

With a mail server set, the first factor of an account whose address is not confirmed
(`user.emailVerified` is false) answers 403 `address_not_confirmed`: send the mail above first.

```typescript
// Turn it on: show `totpURI` as a QR code, keep the backup codes
const { totpURI, backupCodes } = await client.auth.twoFactor.enable(password);
await client.auth.twoFactor.verifyTotp(code);

// Sign in with it
const answer = await client.auth.login(email, password);
if (answer.twoFactorRedirect) await client.auth.twoFactor.verifyTotp(code);

// Confirm a sensitive step with it, whenever the engine asks
const client: ZveltioClient = createZveltioClient({
  baseUrl,
  onStepUpRequired: async (action) => client.auth.stepUp(action, await askForCode()),
});
```

`verifyBackupCode`, `newBackupCodes` and `disable` are beside them. The second
step of a sign-in is held in a cookie, so it works where there is a cookie jar.
Passkeys are the browser's ceremony: use `better-auth/client` with its passkey
plugin against `/api/auth`.

### Actions, functions and saved queries

```typescript
// An extension's action: its result
const invoice = await client.actions.run('finance/invoicing', 'createInvoice', { order: id });
const { actions } = await client.actions.list(); // those the caller may run

// A database function the instance allows: its rows
const rows = await client.rpc<{ day: string; total: number }>('sales_by_day', { days: 30 });

// An edge function: JSON as a value, text as a string, the rest as a Blob
const quote = await client.functions.invoke('quote', { body: { items } });
const feed = await client.functions.invoke('feed', { query: { page: '2' } }); // no body: GET

// A query saved in Studio, under the caller's own rights
const { queries } = await client.savedQueries.list('orders');
const result = await client.savedQueries.run(queries[0].id, { limit: 20 });
```

### History and comments

```typescript
// For the tenant's administrators, signed in
const { revisions } = await client.revisions.list({ collection: 'orders', recordId: id });
// An ordinary update of the record; `skipped` names linked records deleted since
const { skipped } = await client.revisions.revert(revisions[1].id);

// For whoever may read the record
await client.revisions.addComment('orders', id, 'Called the customer.');
const { comments } = await client.revisions.comments('orders', id);
await client.revisions.deleteComment(comments[0].id);
```

### Notifications

```typescript
const { notifications, stats } = await client.notifications.list({ unreadOnly: true });
await client.notifications.markRead(notifications[0].id); // markUnread, markAllRead, delete, clearRead

// In the browser, when the instance has web push
const applicationServerKey = await client.notifications.webPush.publicKey();
if (applicationServerKey) {
  await client.notifications.webPush.subscribe(
    await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey }),
  );
}

// Is this browser on? After a password or factor reset, a ban or a sign-out everywhere it is not, although it kept its half.
const { subscriptions } = await client.notifications.webPush.list();

// In a native app, after each sign-in
await client.notifications.devices.add({ token, platform: 'fcm', device_name: 'Pixel' });
```

### Unit shares (ADR 0080)

An instance administrator who administers the unit manages its shares of one
collection with another unit of its tree (sideways or down, never up). Any
member of a unit may read what is shared with it (`sharedWithMe`):

```typescript
const { shares } = await client.tenants.shares.list(unitId); // what unitId shares out
const incoming = await client.tenants.shares.sharedWithMe(unitId); // what it receives
// Upserts on (grantee, collection, owner): a second call changes access or expiry
const { share } = await client.tenants.shares.put(unitId, {
  grantee_tenant_id: otherUnitId,
  collection: 'employees',
  access: 'read', // or 'read_write' (insert, update, delete; Casbin narrows the verbs)
  expires_at: null, // or a future ISO date
});
await client.tenants.shares.remove(unitId, share.id);
```

Types: `TenantShare`, `TenantShareInput`.

### Storage

```typescript
// Upload a file — the second argument is a folder id; omit it for the root
const { file } = await client.storage.upload(fileInput.files[0], folderId);
// file: { id, original_name, size, mimetype, url, ... }; `url` is null unless the file is public

// Above 8 MB the file goes in parts: a lost connection is waited out and the
// upload goes on from where it was. Progress and cancelling are for those.
const stop = new AbortController();
await client.storage.upload(video, folderId, {
  onProgress: (sent, total) => console.log(`${Math.round((100 * sent) / total)}%`),
  signal: stop.signal,
});

// List files in that folder
const { files } = await client.storage.list(folderId);

// Move it (null: the top level), or rename it; the extension stays
await client.storage.move(file.id, otherFolderId);
await client.storage.rename(file.id, 'Signed contract.pdf');

// The bytes; a link that opens for an hour; an image resized or converted
const blob = await client.storage.download(file.id);
const { url } = await client.storage.signedUrl(file.id);
const thumb = await client.storage.image(file.id, { width: 200, format: 'webp' });
img.src = client.storage.imageUrl(file.id, { width: 200 }); // a page signed in by cookie

// The file a record owns: one address, whatever file it holds, for whoever may read the record,
// where an administrator opened the field (the permit `open_file`)
link.href = client.collection('documents').fileUrl(record.id, 'file');

// Folders
const { folder } = await client.storage.folders.create('Contracts');
await client.storage.folders.update(folder.id, { name: 'Signed contracts' });
const { folders } = await client.storage.folders.list();
await client.storage.folders.delete(folder.id); // what is in it moves to the top level

// Delete file
await client.storage.delete(file.id);
```

`uploadInParts(send, file, options)` of `@zveltio/sdk/upload` is the same upload
where requests go out some other way than the client's: `send(path, init)` makes
one and answers the `Response`. `file` is a `Blob`, or any `{ size, type, slice }` whose
ranges are read as they are sent. `options.onOpened(id)` is called, and waited for, before
the first byte: `id` is the upload's, and the file's once it is whole. Keep it, and a later
run that passes it as `options.resume` goes on from what the engine has (for 24 hours).

### Time Travel (Point-in-Time Queries)

```typescript
// List records as they were at a specific time
const { records } = await client.collection('orders').list({ asOf: '2025-12-31T23:59:59Z' });

// Single record at a specific time
const { record, time_travel } = await client
  .collection('orders')
  .getAsOf('uuid', '2025-12-31T23:59:59Z');
// time_travel: { as_of, snapshot_at }
```

### Raw HTTP

```typescript
// GET / POST / PATCH / DELETE
const result = await client.get('/api/collections');
const created = await client.post('/api/data/products', { name: 'Widget' });
const updated = await client.patch('/api/data/products/id', { price: 99 });
await client.delete('/api/data/products/id');

// File upload (multipart)
const fd = new FormData();
fd.append('file', file);
const result = await client.upload('/api/storage/upload', fd);
```

### Themes (`@zveltio/sdk/theme`)

A theme is data (daisyUI 5 tokens): `colors` is the light palette, `dark.colors`
the dark one, and `scheme` forces one of them (absent, the device decides). The
`@zveltio/sdk/theme` subpath imports nothing, so any front end can use it
without the rest of the SDK (ADR 0076).

```typescript
import { checkTheme, contrastRatio, paletteFromColor, readyThemes } from '@zveltio/sdk/theme';

const { light, dark } = paletteFromColor('#0369a1')!; // every text pair at WCAG AA
const theme = { colors: light, dark: { colors: dark } };

checkTheme(theme);
// { errors: [], warnings: [] }
// errors: an `X-content` on `X` pair (primary … error, base-content on base-100)
//   below 4.5:1, with `path` naming the text colour, e.g. "/dark/colors/primary-content"
// warnings: base-content on base-200 / base-300 below 4.5:1

contrastRatio('#777777', '#ffffff'); // 4.48
readyThemes().map((t) => t.id); // ocean, forest, sunset, grape, rose, slate, amber, teal
```

`isThemeColor` and `isThemeLength` are the value checks a theme write applies:
a colour is `#rgb[a]`, `#rrggbb[aa]` or `oklch(L C H)`, a length `0` or a `rem`/`px`
value, never free text. A pair with one side unset is not judged: that side is
daisyUI's default, which the module does not hold.

Something an author styles (a block of a page) stores a theme colour by name,
`primary`, not as CSS: it then follows the theme when the theme changes and in
dark mode. `cssColor` and `cssRadius` turn a stored value into CSS, and every
renderer draws through them:

```typescript
import { cssColor, cssRadius } from '@zveltio/sdk/theme';

cssColor('primary'); // 'var(--color-primary)' (any of THEME_COLORS)
cssColor('#1e293b'); // '#1e293b' (hex, a CSS keyword, or one colour function)
cssColor('red;top:0'); // undefined: nothing that could end the declaration
cssRadius('box'); // 'var(--radius-box)' (any of THEME_RADII: selector, field, box)
cssRadius(12); // '12px'
```

`themeOf` reads a theme out of a `json` field (`null` when there is none).

The engine applies the same rule when a theme is written: `checkTheme` errors
are refused with 422 `theme.contrast_too_low`, its warnings come back in the
answer (see the [API reference](./api-reference.md#theme-put-apitenantscurrenttheme-put-apisettingstheme-patch-apisettingsbulk)).

### Excel and ZIP files (`@zveltio/sdk/xlsx`)

For an extension's action, or any program, that hands out or takes in a file. It
has no dependency and needs only the web platform.

```typescript
import { fromXlsxDateTime, readXlsx, toXlsxDateTime, writeXlsx, zip } from '@zveltio/sdk/xlsx';

const book = await writeXlsx(
  [
    {
      name: 'Orders', // at most 31 characters
      columns: [['Number', 14], ['Date', 12], ['Total', 14, 'amount']], // title, width, two decimals
      rows: [['F-1', { date: '2026-12-28' }, 119.5]],
    },
  ],
  '2026-12-28', // the date the file carries
);

const rows = await readXlsx(book, { maxBytes: 50_000_000 });
// [['Number', 'Date', 'Total'], ['F-1', { date: '2026-12-28' }, 119.5]]

const archive = await zip([{ name: 'orders.xlsx', bytes: book }], '2026-12-28');
```

A cell is a string, a number, a boolean, `{ date }`, `{ time }`, `{ dateTime }` or
`null`. Text is written as text, never as a formula. A workbook has no time zone:
`toXlsxDateTime(instant, timeZone)` and `fromXlsxDateTime(dateTime, timeZone)` turn
an instant into the clock of a zone and back.

`readXlsx` gives the first sheet that is not hidden, a formula as its last value.
`maxBytes` is what the file may unpack to, since a small archive can hold a huge
one; past it, and for a file that is damaged or not a workbook, it throws a
`ZipError`. `unzip(bytes, maxBytes)` reads an archive the same way.

### Pages (`@zveltio/sdk/page`)

A page of the `content/pages` extension is a list of blocks. The
`@zveltio/sdk/page` subpath holds the page model every editor and renderer
shares (ADR 0077): the block vocabulary (`BLOCK_TYPES` the editor offers,
`LEGACY_BLOCK_TYPES` older pages still carry), the `Block` shape, the stored
key of a block's style and width at each size, the tree operations and a
structural check. It imports nothing.

```typescript
import {
  type Block, BREAKPOINTS, insertAt, moveTo, spanKey, styleKey, validateBlocks,
} from '@zveltio/sdk/page';

BREAKPOINTS.map(styleKey); // ['style', 'style_tablet', 'style_desktop']
BREAKPOINTS.map(spanKey); // ['col_span_mobile', 'col_span', 'col_span_desktop'] (twelfths)

let blocks: Block[] = [{ id: 'box', type: 'container', content: { children: [] } }];
blocks = insertAt(blocks, 'box', 0, { id: 'hi', type: 'hero', content: { title: 'Hi' } });
blocks = moveTo(blocks, 'hi', null, 0); // by id; a container never lands inside itself

validateBlocks([{ type: 'marquee' }, { type: 'hero', col_span: 13 }], '/blocks');
// [{ pointer: '/blocks/0/type', code: 'unknown_type', detail: … },
//  { pointer: '/blocks/1/col_span', code: 'invalid_span', detail: … }]
```

Every tree operation returns a new tree. A `container` holds blocks in
`content.children`; a `collection_list` drawn as a template holds one block in
`content.item_template`. `validateBlocks` returns entries in the engine's
`errors[]` shape (`pointer`, `detail`, `code`); it accepts what a renderer
already tolerates (numeric strings, unset values, keys it does not know), so a
page stored before it passes. A style's `backgroundColor` and `textColor` hold a
theme colour by name (`primary`) or a CSS colour of the author's own, and
`borderRadius` a corner of the theme by name (`BLOCK_RADII`: `selector`,
`field`, `box`) or a number of pixels; `cssColor` and `cssRadius` of
`@zveltio/sdk/theme` draw them. So do the colours in `content` (a hero's
`bg_color` and `text_color`, the `color` of an icon, an icon box and a divider).
The check refuses a corner it does not know and a colour that is not text; a
colour no renderer can draw is dropped when the page is drawn. HTML sanitising is not in the SDK: the server and
the browser use different libraries for it.

Leaf blocks and what they read from `content` beyond the obvious ones: `tabs`
and `accordion` keep `items` of `{ title, content }` (content is HTML; an
accordion may set `open_first`), `icon_box` keeps `icon` (a name from the
renderer's icon set), `title`, `text`, `href`, `align` (`center` or `left`),
`counter` keeps `value` (a number), `prefix`, `suffix`, `label`, `duration`
(ms), and `countdown` keeps `target` (an ISO date-time with its offset),
`label` and `expired_text`. `@zveltio/ui`'s `PageBlock` (Svelte) and
`@zveltio/react`'s `PageBlock` draw all of them. Every link a block carries
goes through `safeHref` (relative, `#`, `?`, http(s), `mailto:`, `tel:`;
anything else becomes `#`), and a video is framed only when `safeFrameSrc`
accepts its source (http(s)); both are in this subpath, so every renderer
applies the same rule.

#### Ready-made parts and pages

The same subpath carries ready-made page parts (`READY_PARTS`: a hero, three
features, questions and answers in an accordion (`faq`), a team, a call to
action, …, each in a category of
`READY_PART_CATEGORIES`) and the pages a new page can start from
(`READY_PAGES`: `home`, `about`, `services`, `contact`, `landing`, each a list
of part ids). They are data: every label and every placeholder text is an i18n
key, and `READY_PAGE_MESSAGES` holds the English text of each key. No part sets
a colour, so the site's theme decides how it looks.

```typescript
import { instantiate, instantiatePage, readyPart, READY_PAGE_MESSAGES } from '@zveltio/sdk/page';

// Your front end's translation of a key, or undefined to fall back to English.
const translate = (key: string) => myMessages[key];

const blocks = instantiatePage('home', { translate }); // a whole page, fresh ids
const more = instantiate(readyPart('cta')!.blocks, { translate }); // one part, dropped again
READY_PAGE_MESSAGES['page.ready.page.home.label']; // 'Home'
```

`instantiate` gives every block a new id (one part dropped twice never shares
an id) and replaces every key with its text. A rich text body is made of plain
texts, each escaped and wrapped in its tag (`<h2>`, `<p>`, …), so a translation
never carries HTML. Every result passes `validateBlocks`.

Pages name fields of other collections as text, so they do not follow a field that is renamed. The extension's
`renameField` action (2.15.0, "Follow a renamed field" on the Pages screen) writes the new name in drafts, published
pages, revisions, layouts and, since 2.16.0, reusable sections: `POST /ext/content/pages/actions/renameField` with
`{ "collection": "products", "from": "price", "to": "unit_price" }`. It answers how many of each it changed, or `404`
when no page uses the old name.

The `content/pages` extension's `seed` action (2.10.0) uses them for sample
pages: `POST /ext/content/pages/actions/seed` with `{ "site_id": "…" }` adds one
draft per ready-made page to the site, with the English text, skips a slug the
site already has, and makes `home` the homepage only when the site has none.
Nothing is published.

#### The site frame (ADR 0078)

A site's header and footer and the layout a page is drawn in are data
(`content/pages` 2.12.0: `page_sites.header` / `footer`, `page_layouts`,
`page_menus`). The same subpath reads them, so a key an author left out takes
the same default in every front end:

```ts
import { menuHref, pageLayout, siteFooter, siteHeader, siteMenu } from '@zveltio/sdk/page';

siteHeader(site.header);  // { arrangement, width, logo, menu, sticky, mobile, cta }
siteFooter(site.footer);  // { arrangement, width, logo, menu }
pageLayout(layoutRow);    // { id, name, show_header, width, sidebar, sections_before, sections_after }
siteMenu(menu.items).map(menuHref); // '/', '/about', or a URL through safeHref
```

| Key | Choices | Default |
|---|---|---|
| `arrangement` (header, footer) | `inline`, `centered`, `stacked` | `inline` |
| `width` (header, footer) | `narrow`, `normal`, `wide`, `full` | `normal` |
| `logo` | `true`, `false` | header `true`, footer `false` |
| `menu` | `true`, `false` | `true` |
| `sticky` (header) | `true`, `false` | `true` |
| `mobile` (header on a phone) | `same`, `compact`, `burger`, `hidden` | `burger` |
| `cta` (header) | `{ "label", "url" }` or none | none |
| layout `width` | `inherit` (the page's blocks set their own), or a frame width | `inherit` |
| layout `sidebar` | `none`, `left`, `right` (holds the `main` menu) | `none` |

The header's call to action is `{ "label": "Contact us", "url": "/contact" }`
and no other key: a label of 1 to 80 characters that is not only spaces, and a
URL of up to 2048 characters that is a path on the site, an `#anchor`, an
http(s) address, `mailto:` or `tel:`. A `page_sites` validation rule refuses
any other `cta` at write; `headerCta` reads it the same way.

`loadPage` (the extension's client) returns the page with `frame` (header,
footer, menus) and `layout`: the layout the page names, else its site's
default, else the built-in one. `@zveltio/ui`'s `SiteFrame.svelte` draws them
around the page; the host passes its block renderer as the `sections` snippet
for the layout's sections.

Since 2.17.0 the page also has `alternates`: where it is in each language it is
published in, for `<link rel="alternate" hreflang>` in its head. Since 2.20.0 a
host asks `loadAddress(fetch, path, { site })` with the whole path after the
site's root: it answers `{ page }` (what `loadPage` gives, a record page with its
record at `<slug>/<key>` included), `{ moved }`, the path to answer a 301 with,
or `null`, a 404.

A host that draws pages on a server calls `useServerSanitizer` once, from a
module only its server loads (the App's `hooks.server.ts`), with a sanitizer that
takes the extension's `HTML_RULES` (`sanitize-html`). Authored text then has its
headings and links in the first answer; without it, only its words.

#### Reusable sections (ADR 0078)

A section is a list of blocks saved once in `page_sections` (`content/pages`
2.16.0: `site_id`, `name`, `blocks`; one name per site) and placed on any page of that site, or before and after every
page of a layout. A page holds it by reference:

```json
{ "type": "section", "content": { "section_id": "7b0e6c1e-…" } }
```

A section is read when the page is drawn, so a saved change shows on every page that holds it, with nothing to publish
again. `loadPage` reads the sections as the visitor and puts their blocks in the section block's `content.children`. A
section that was deleted, belongs to another site or may not be read by the visitor is left out, and the page is drawn
without it. `page_sections` gets no default role grant: give the `public` role read on it, as on `page_layouts`. A host
that reads pages by itself does the same with three functions of this subpath:

```ts
import { resolveSections, sectionIds, validateSection } from '@zveltio/sdk/page';

sectionIds(page.blocks);                        // the ids to read, each once, containers included
resolveSections(page.blocks, { [id]: blocks }); // a new tree, the missing sections left out
validateSection(blocks, '/blocks');             // the same errors[] as validateBlocks
```

A section holds no other section and nests at most `SECTION_MAX_DEPTH` (4) levels. `{{field}}` in it is not filled from
the record of the page around it; a data block in it still fills its own cards.

The `saveSection` action creates one or, with `id`, changes it: `POST /ext/content/pages/actions/saveSection` with
`{ "site_id": "…", "name": "Banner", "blocks": […] }`. It checks the blocks, sanitizes their HTML, and refuses more than
30000 characters. A write to `page_sections` through the data API is not sanitized, so the collection's validation rules
refuse any HTML the sanitizer would change.

---

## @zveltio/react — React Hooks

### Setup

```tsx
import { createZveltioClient } from '@zveltio/sdk';
import { ZveltioProvider } from '@zveltio/react';

const client = createZveltioClient({ baseUrl: 'https://api.yourapp.com' });

function App() {
  return (
    <ZveltioProvider client={client}>
      <YourApp />
    </ZveltioProvider>
  );
}
```

### useCollection

```tsx
import { useCollection } from '@zveltio/react';

function PostsList() {
  const { data, loading, error, refetch } = useCollection('posts', {
    sort: 'created_at',
    order: 'desc',
    filter: { status: 'published' },
  });

  if (loading) return <Spinner />;
  if (error) return <Error message={error.message} />;

  return (
    <>
      {data?.map(post => <PostCard key={post.id} post={post} />)}
      <button onClick={refetch}>Refresh</button>
    </>
  );
}
```

### useRecord

```tsx
import { useRecord } from '@zveltio/react';

function PostDetail({ id }: { id: string }) {
  const { data: post, loading, error, refetch } = useRecord('posts', id);

  if (loading) return <Spinner />;
  if (!post) return <NotFound />;

  return <article>{post.title}</article>;
}
```

### useAuth

```tsx
import { useAuth } from '@zveltio/react';

function AuthButton() {
  const { data, loading, error, login, logout, signup } = useAuth();

  if (loading) return <Spinner />;

  if (!data?.user) {
    return (
      <>
        {error && <p>{error.message}</p>}
        <button onClick={() => login('user@example.com', 'password').catch(() => {})}>
          Sign In
        </button>
      </>
    );
  }

  return (
    <div>
      Welcome, {data.user.name}
      <button onClick={logout}>Sign Out</button>
    </div>
  );
}
```

`error` is set when a sign-in is refused, and also when the server could not be
asked who is signed in: the user is `null` then too, but nobody was signed out.

### useStorage

```tsx
import { useStorage } from '@zveltio/react';

function FileUpload() {
  const { upload, list, remove, uploading, error } = useStorage();
  const folderId = undefined; // or a folder's id

  const handleUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const stored = await upload(file, folderId);
    console.log(stored.id, stored.original_name);
  };

  return (
    <>
      <input type="file" onChange={handleUpload} disabled={uploading} />
      {uploading && <span>Uploading...</span>}
      {error && <span>{error.message}</span>}
    </>
  );
}
```

### useRealtime

```tsx
import { useRealtime, useZveltioClient } from '@zveltio/react';

function LiveOrders() {
  const client = useZveltioClient();
  const [orders, setOrders] = useState([]);

  useRealtime(
    'https://api.yourapp.com',
    'orders',
    'insert', // filter by event type, or null for all events
    async (event) => {
      // `data` comes only when the engine sends it; otherwise read by `id`.
      const order = event.data ?? (await client.collection('orders').get(event.id));
      setOrders(prev => [order, ...prev]);
    }
  );

  return <OrderList orders={orders} />;
}
```

### useSyncCollection (Offline-First)

```tsx
import { useSyncCollection } from '@zveltio/react';

function OfflineNotes() {
  const { data, loading, error } = useSyncCollection('notes', {
    realtimeUrl: 'https://api.yourapp.com',
    syncInterval: 30000, // 30s background sync
  });

  return <NotesList notes={data ?? []} />;
}
```

### Page blocks

`PageBlock` draws one stored block of a `content/pages` page (ADR 0077), the
React counterpart of `@zveltio/ui`'s: the same markup and the same Tailwind and
daisyUI class names, so the site's theme styles it alike (a Tailwind build must
scan the package, e.g. `@source "../node_modules/@zveltio/react/dist";`). Rich
text is a `prose` element, so the build also needs
`@plugin '@tailwindcss/typography';`. It draws leaves only: a `container`, a `section` or a `collection_list` holds other blocks, and
laying out a level of blocks is yours.

```tsx
import DOMPurify from 'dompurify';
import { PageBlock } from '@zveltio/react';

<PageBlock
  block={block}
  sanitize={(html) => DOMPurify.sanitize(html)} // every HTML field goes through it
  icons={{ star: 'M12 2l3 7h7l-5.5 4 2 7-6.5-4.5L5.5 20l2-7L2 9h7z' }} // name → 24×24 path
  frames // false: a video is not framed
  placeholder={(b) => null} // what to draw for a block it draws nothing for
/>;
```

Only the fields that hold HTML (`richtext`/`text`, `html`/`embed`, `columns`, a
tab or accordion item's `content`) go through `sanitize`; every title, caption
and label is text, which React escapes. A colour reaches a style only
through `cssColor` (a theme colour by name, or a CSS colour), and a link only
through `safeHref`. On a
server, a counter shows its final figure and a countdown shows dashes; in a
browser the counter counts up when it scrolls into view and the countdown
follows the reader's clock and language. Tabs follow the WAI-ARIA tab pattern
(arrow keys, Home, End).

---

## @zveltio/vue — Vue Composables

### Setup

```typescript
// main.ts
import { createApp } from 'vue';
import { createZveltioClient } from '@zveltio/sdk';
import { ZveltioPlugin } from '@zveltio/vue';
import App from './App.vue';

const client = createZveltioClient({ baseUrl: 'https://api.yourapp.com' });

createApp(App)
  .use(ZveltioPlugin, { client })
  .mount('#app');
```

### useCollection

```vue
<script setup lang="ts">
import { useCollection } from '@zveltio/vue';

const { data: posts, loading, error, refetch } = useCollection('posts', {
  sort: 'created_at',
  order: 'desc',
});
</script>

<template>
  <div v-if="loading">Loading...</div>
  <ul v-else>
    <li v-for="post in posts" :key="post.id">{{ post.title }}</li>
  </ul>
  <button @click="refetch">Refresh</button>
</template>
```

### useRecord

```vue
<script setup lang="ts">
import { useRecord } from '@zveltio/vue';

const props = defineProps<{ id: string }>();
// A getter follows the prop; `props.id` alone would be read once, at setup.
const { data: post, loading, error } = useRecord('posts', () => props.id);
</script>
```

### useAuth

```vue
<script setup lang="ts">
import { useAuth } from '@zveltio/vue';

const { user, session, loading, error, login, logout, signup } = useAuth();
</script>

<template>
  <div v-if="loading">...</div>
  <div v-else-if="!user">
    <p v-if="error">{{ error.message }}</p>
    <button @click="login('email', 'pass').catch(() => {})">Sign In</button>
  </div>
  <div v-else>
    Welcome {{ user.name }}
    <button @click="logout">Sign Out</button>
  </div>
</template>
```

### useStorage

```vue
<script setup lang="ts">
import { useStorage } from '@zveltio/vue';

const { upload, list, remove, uploading, error } = useStorage();

async function onFileChange(e: Event) {
  const file = (e.target as HTMLInputElement).files?.[0];
  if (file) await upload(file); // or upload(file, folderId): a folder's id, never its name
}
</script>
```

### useRealtime

```vue
<script setup lang="ts">
import { inject, ref } from 'vue';
import type { ZveltioClient } from '@zveltio/sdk';
import { useRealtime, ZVELTIO_CLIENT_KEY } from '@zveltio/vue';

const client = inject(ZVELTIO_CLIENT_KEY) as ZveltioClient;

const orders = ref<any[]>([]);

useRealtime(
  'https://api.yourapp.com',
  'orders',
  'insert', // filter by event type, or null for all events
  async (event) => {
    // `data` comes only when the engine sends it; otherwise read by `id`.
    const order = event.data ?? (await client.collection('orders').get(event.id));
    orders.value = [order, ...orders.value];
  },
);
</script>

<template>
  <ul>
    <li v-for="order in orders" :key="order.id">{{ order.id }}</li>
  </ul>
</template>
```

### useSyncCollection (Offline-First)

```vue
<script setup lang="ts">
import { useSyncCollection } from '@zveltio/vue';

const { data: notes, loading } = useSyncCollection('notes', {
  realtimeUrl: 'https://api.yourapp.com',
});
</script>
```

---

## Local-First & Offline Sync

The `SyncManager` and `LocalStore` from `@zveltio/sdk` enable offline-first applications with IndexedDB storage and automatic background synchronization.

### LocalStore (IndexedDB)

The store under `SyncManager`. Use the manager's `collection(name)` for records;
open the store beside it to save a file offline.

```typescript
import { LocalStore } from '@zveltio/sdk';

const store = new LocalStore(); // one database per origin
await store.open();

const id = crypto.randomUUID();
const photo = await store.saveBlob(file, 'visits', id, 'photo');
await sync.collection('visits').create({ id, title: 'Site visit', photo });
```

At the next sync the file is uploaded first and the field holds what a `file` field
takes, `{ id, name, size, type }`. The record waits until its file is on the server.

### SyncManager

```typescript
import { createZveltioClient, SyncManager } from '@zveltio/sdk';

const client = createZveltioClient({ baseUrl: 'https://api.yourapp.com' });
const sync = new SyncManager(client, { syncInterval: 30000 });

// Start — connects realtime WebSocket and begins background sync
await sync.start('https://api.yourapp.com');

// Collection proxy (reads from IndexedDB, writes queue to server)
const notes = sync.collection('notes');
const allNotes = await notes.list();
const note = await notes.get('id');
const created = await notes.create({ title: 'New note' });
await notes.update('id', { title: 'Updated' });
await notes.delete('id');

// Force immediate sync
await sync.syncNow();

// Real-time updates
notes.subscribe((records) => {
  console.log('Notes updated:', records);
});

// Stop
sync.stop();
```

Writes go through `POST /api/sync/push`, so a record keeps the id the device gave
it. It takes a signed-in user's session; an API key's writes are refused. An
update sends only the fields it changed. Being offline, signed out or facing a
server that is down costs a write nothing: it waits. One the server refuses is
tried `maxRetries` times (5), each wait twice the last, and stays `pending` with the
reason in `store.getPendingOps()`; editing the record sends it again, corrected.
`onConflict(local, server)` picks the record to keep when the server already holds
another one with the id of a create; without it, the server's.

An application that reads from the server, and only wants its writes to survive a lost connection, queues them with
`sync.keep({ collection, id, operation, data })`; `mayHaveLanded: true` says that a create was sent under that id and not
answered. `sync.waiting()` lists what is not sent yet, one entry for each record, with the server's `error` when it refused
it; `sync.retry(collection, id)` sends that one again and `sync.discard(collection, id)` gives it up. The App works this way.

Once started, the manager also brings what the server holds: a collection somebody
subscribes to is pulled at the subscription, at every `syncInterval`, after each
write sent and when the connection returns. The first call of the subscriber has
the rows on the device; the pulled ones follow. An API key has no `/api/sync/pull`,
so its client reads the collection whole, once, and again only after being offline.

`sync.pull(['notes'])` asks for a collection by name, subscribed or not. Either way
what arrives is what changed since the last pull, deletes included. On the
first pull of a manager, on the first after the connection returns and once an
hour it also compares the rows held with those the user may read now: a row they
lost (a row rule, a role or a share changed) is dropped, unless it holds an edit
not yet pushed, and one they gained is fetched.

To hold part of a collection, name the rows, in the shape of `list()`'s `filter`:

```typescript
const sync = new SyncManager(client, { filters: { orders: { region: 'north' } } });
```

A row that stops matching leaves the device at the next pull. A changed filter pulls
the collection again from nothing, so a window that moves every day is a full pull
every day. A row the user may not read never arrives, filter or not: a filter saves
space and time, it protects nothing.

### Svelte Integration

```typescript
// In a Svelte 5 component — each helper takes a setter and returns its cleanup
import { useSyncCollection, useSyncStatus } from '@zveltio/sdk';

let notes = $state<any[]>([]);
let status = $state({ pending: 0, conflicts: 0, isOnline: true });

const unsub = useSyncCollection(sync, 'notes', (records) => (notes = records));
const unsubStatus = useSyncStatus(sync, (s) => (status = s));
onDestroy(() => { unsub(); unsubStatus(); });
```

---

## Real-Time WebSocket

### Direct WebSocket client

```typescript
import { ZveltioRealtime } from '@zveltio/sdk';

const realtime = new ZveltioRealtime('https://api.yourapp.com');
realtime.connect();

// Subscribe to a collection
const unsubscribe = realtime.subscribe('orders', (msg) => {
  // msg: RealtimeRecordEvent — { type: 'event', collection, event, id, data?, timestamp }
  // `id` is always set. `data` comes only when the engine sends it; without it,
  // read the record by `id` through the data API.
  console.log(msg.event, msg.id, msg.data);
});

// Unsubscribe
unsubscribe();

// A dropped connection is opened again by itself; this ends it for good
realtime.disconnect();
```

#### Who has a record open

```typescript
// This person has the order open; the callback hears who else does
const leave = realtime.presence('orders', order.id, (users) => {
  if (!users) return closeOrder(); // it may not be read, or no longer
  showAvatars(users.filter((u) => u.id !== me.id)); // [{ id, name }], the whole list each time
});

leave(); // or disconnect()
```

For signed-in users only. The rules are in the
[API reference](./api-reference.md#presence-who-has-a-record-open).

#### From a server

From a server (Bun or Node), authenticate with an API key instead of a session
cookie. The key's scopes decide which collections the socket may subscribe to,
exactly as they do over REST. Browsers cannot set headers on a WebSocket and use
the session cookie; never ship an API key to a browser.

```typescript
const realtime = new ZveltioRealtime('https://api.yourapp.com', {
  headers: { 'X-API-Key': process.env.ZVELTIO_API_KEY! },
});
```

### WebSocket protocol

```json
// Subscribe
{ "type": "subscribe", "collections": ["orders"] }

// Unsubscribe
{ "type": "unsubscribe", "collections": ["orders"] }

// Ping / keepalive
{ "type": "ping" }

// Who has a record open: see presence()
{ "type": "subscribe", "channel": "record:orders:<id>" }

// Incoming events: `event` is insert, update or delete; `data` is not always there
{ "type": "event", "collection": "orders", "event": "update", "id": "...", "data": { ... }, "timestamp": 1790000000000 }
```

WebSocket endpoint: `ws://your-engine/api/ws`

The socket follows one tenant, the one the upgrade names: the `X-Tenant-Slug` header, or `?tenant=<slug>` where no header
can be set (a browser), else the address's. The caller must be a member. `new ZveltioRealtime(url, { tenant: () => slug })`
sends it; `SyncManager` takes the client's.

A socket lives only as long as what it authenticated with. When that session is
signed out, revoked or expires, its user is deactivated or deleted, or that API
key is revoked, expires or its creator is deactivated, the engine closes the
socket with code `4001` (`Unauthorized`) and a reconnect is refused with 401. An
SSE stream (`/api/realtime/stream`) ends the same way.

The SDK clients do not retry a `4001`; they tell you instead. Sign in again (or
swap the key), then call `connect()`:

```typescript
realtime.onUnauthorized(() => {
  // the session or key is gone — re-authenticate, then realtime.connect()
});
```

Until you call `connect()` again, `subscribe()` only records the subscription and
sends it on that connect. Any other close is retried until `disconnect()`: ten
times with a growing wait of up to 30 seconds, then every five minutes. A refused
upgrade (401) looks like an ordinary drop to a WebSocket in every runtime, so it is
retried the same way. `watchSchema({ apiKey })` sends its key on the socket as
`X-API-Key`.

A key whose scopes are narrowed while its socket is open loses the collections
it no longer covers: the socket stays open and receives
`{ "type": "unsubscribed", "collections": [...], "reason": "forbidden" }`.
An SSE stream opened with the key ends instead — its collections are its URL —
and a reconnect is answered with the collections the key still reads.

Schema changes arrive on the `$schema` channel
(`{ "type": "subscribe", "channel": "$schema" }`) as
`{ "type": "schema:changed", "collection": "orders", "action": "create" | "alter" | "drop", "timestamp": … }`
— the name and the verb, never the fields, from every tenant's host alike:
collections are instance-wide. Two principals may subscribe: a signed-in user
who may alter collections (the gate of `/api/collections`), passed as
`watchSchema(url, out, { headers: { cookie } })`, and a root-tenant API key
holding the explicit scope `{ "collection": "$schema", "actions": ["read"] }`,
passed as `watchSchema(url, out, { apiKey })` — that scope reads the schema and
nothing else, and a `*` scope does not include it. The subscription ends with
`"reason": "forbidden"` once that right is revoked, and a revoked key's socket
is closed.
