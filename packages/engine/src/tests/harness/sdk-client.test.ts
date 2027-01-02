/**
 * The SDK reaches the whole API a signed-in person or an app uses: every method
 * of `createZveltioClient` runs here against the engine's own routes, and at the
 * end every route of those groups was called by one of them or stands in
 * `NOT_IN_CLIENT` with the reason. A new route therefore needs an SDK method or
 * a written reason, and a method that names no route fails.
 */

import { createZveltioClient, encodeVector, type ZveltioClient } from '@zveltio/sdk';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { getAuth } from '../../lib/auth.js';
import { DDLManager } from '../../lib/data/index.js';
import { invalidateActivationCache } from '../../lib/extensions/activation.js';
import { hashInvitationToken } from '../../lib/security/index.js';
import { getEnforcer, invalidateUserPermCache } from '../../lib/tenancy/permissions.js';
import { DEFAULT_TENANT_ID } from '../../lib/tenancy/tenant-manager.js';
import { extensionAuthGate } from '../../middleware/extension-auth-gate.js';
import { sessionPrefetch } from '../../middleware/session-prefetch.js';
import { tenantMiddleware } from '../../middleware/tenant.js';
import { API_GROUPS } from '../../routes/openapi.js';
import {
  asDefaultTenant,
  asEveryTenant,
  createGodSession,
  createMemberSession,
  dropTestCollection,
  forgetRuleObjects,
  getTestApp,
  harnessAvailable,
  ruleObjects,
} from '../../testing/app-harness.js';
import { totpCode } from '../../testing/step-up.js';
import { type WorkerFixtures, workerFixtures } from '../../testing/worker-fixture.js';

const d = harnessAvailable() ? describe : describe.skip;
const STAMP = Date.now();
const COLL = `sdkc_${STAMP}`;
const OWNERS = `sdkc_owner_${STAMP}`;
const FN = `sdkc-fn-${STAMP}`;
const RPC = `sdkc_rpc_${STAMP}`;
const EXT = `sdkc-ext-${STAMP}`;
const RES = `sdkc_res_${STAMP}`;
const ENGINE = 'http://engine.test';
const PASSWORD = 'HarnessMember123!';

/** The groups an app talks to. The rest have a reason in `ADMIN_GROUPS`. */
const APP_GROUPS = [
  'actions',
  'data',
  'fn',
  'invitations',
  'me',
  'notifications',
  'realtime',
  'revisions',
  'rpc',
  'saved-queries',
  'sign-in',
  'storage',
  'tenants',
];

const ELSEWHERE = {
  auth: 'better-auth answers these; the sign-in methods are driven below, passkeys need the browser client of better-auth',
  sync: 'SyncManager (sync-manager-sdk.test.ts)',
  electric: 'the offline provider of @zveltio/sdk/offline',
  ws: 'ZveltioRealtime and watchSchema',
  'api-keys': 'auth.apiKey reads the own key; issuing instance keys is administration',
};
const ADMIN = 'configuration, for Studio and the CLI; client.get/post reach it';
const GONE = 'removed; answers 410 with the replacement';
/** Every other mounted group, and why the client names no method for it. */
const OTHER_GROUPS: Record<string, string> = {
  ...ELSEWHERE,
  admin: ADMIN,
  backup: ADMIN,
  collections: ADMIN,
  'edge-functions': ADMIN,
  erd: ADMIN,
  extensions: ADMIN,
  flows: ADMIN,
  health: 'for monitoring',
  marketplace: ADMIN,
  'openapi.json': 'the description itself',
  permissions: ADMIN,
  relations: ADMIN,
  settings: ADMIN,
  users: ADMIN,
  validation: ADMIN,
  webhooks: ADMIN,
  approvals: GONE,
  export: GONE,
  import: GONE,
  insights: GONE,
  media: GONE,
  schema: GONE,
  templates: GONE,
};

/** Routes of an app group that no method calls. A `*` ends a prefix. */
const NOT_IN_CLIENT: Record<string, string> = {
  'GET /api/data': 'the list of collections, for tools that read the schema',
  'PUT /api/data/:collection/:id': 'the same update as PATCH',
  'GET /api/data/:collection/:id/files/:field':
    'collection().fileUrl gives its address (data-record-file.test.ts)',
  'POST /api/notifications/broadcast': ADMIN,
  'GET /api/realtime/stream': 'server-sent events; ZveltioRealtime uses the socket',
  'POST /api/realtime/broadcast/:channel': ADMIN,
  'GET /api/realtime/connections': ADMIN,
  'POST /api/realtime/publish': ADMIN,
  'GET /api/rpc': ADMIN,
  'POST /api/rpc': ADMIN,
  'PATCH /api/rpc/:id': ADMIN,
  'DELETE /api/rpc/:id': ADMIN,
  'POST /api/saved-queries': 'made in Studio',
  'POST /api/saved-queries/execute': 'made in Studio; an app filters the collection',
  'POST /api/saved-queries/preview-url': 'made in Studio',
  'GET /api/saved-queries/:id': 'made in Studio',
  'PUT /api/saved-queries/:id': 'made in Studio',
  'DELETE /api/saved-queries/:id': 'made in Studio',
  'GET /api/storage/uploads/:id': 'storage.upload, when a connection was lost (sdk upload.test.ts)',
  'DELETE /api/storage/uploads/:id': 'storage.upload, when it is cancelled (sdk upload.test.ts)',
  'GET /api/tenants': ADMIN,
  'POST /api/tenants': ADMIN,
  'PATCH /api/tenants/:id': ADMIN,
  'DELETE /api/tenants/:id': ADMIN,
  'GET /api/tenants/:id/environments': ADMIN,
  'POST /api/tenants/:id/environments': ADMIN,
  'POST /api/tenants/:id/enable-rls/:collection': ADMIN,
  'GET /api/tenants/:id/members': ADMIN,
  'POST /api/tenants/:id/members': ADMIN,
  'DELETE /api/tenants/:id/members/:userId': ADMIN,
  '* /api/tenants/current/*': ADMIN,
};

type Rec = Record<string, unknown>;

d('the SDK client against the engine', () => {
  let app: Hono;
  let extApp: Hono;
  let db: Database;
  let fx: WorkerFixtures;
  let me: Awaited<ReturnType<typeof createMemberSession>>;
  let god = '';
  let ownerId = '';
  let queryId = '';
  const realFetch = globalThis.fetch;
  /** `METHOD /path` of each request, without its query. */
  const sent = new Set<string>();

  /** A client whose cookie jar holds `cookie`. */
  const signedIn = (cookie: string) =>
    createZveltioClient({ baseUrl: ENGINE, headers: { 'X-Test-Cookie': cookie } });
  let client: ZveltioClient;
  let admin: ZveltioClient;
  const rows = () => client.collection(COLL);
  const status = (p: Promise<unknown>) =>
    p.then(
      () => 200,
      (e: { status?: number }) => e.status,
    );

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    god = await createGodSession(app, db);
    const field = (name: string, type: string, extra: Rec = {}) => ({
      name,
      type,
      required: false,
      unique: false,
      indexed: false,
      ...extra,
    });
    await DDLManager.createCollection(db, {
      name: OWNERS,
      fields: [field('name', 'text'), field('code', 'text', { unique: true })],
    } as never);
    await DDLManager.createCollection(db, {
      name: COLL,
      fields: [
        field('title', 'text', { required: true }),
        field('n', 'number'),
        field('owner', 'm2o', { options: { related_collection: OWNERS } }),
        field('embedding', 'vector', { options: { dimensions: 3 } }),
      ],
    } as never);
    const all = ['read', 'create', 'update', 'delete'];
    me = await createMemberSession(app, db, {
      grants: [
        { collection: COLL, actions: all },
        { collection: OWNERS, actions: all },
        { collection: '$edge', actions: ['execute'] },
      ],
    });
    await asDefaultTenant(db, (t) =>
      t
        .insertInto('zv_edge_functions')
        .values({
          name: FN,
          display_name: FN,
          code: `async function handler(req) {
            if (req.method === 'GET') return { status: 200, body: { q: req.query } };
            return { status: 200, body: { got: req.body } };
          }`,
          http_method: 'ANY',
          path: `/api/fn/${FN}`,
        } as never)
        .execute(),
    );
    await sql`
      CREATE OR REPLACE FUNCTION ${sql.raw(`"${RPC}"`)}(n int) RETURNS TABLE (twice int)
      LANGUAGE sql STABLE AS $$ SELECT n * 2 $$`.execute(db);
    await sql`INSERT INTO zvd_rpc_functions (function_name, required_role)
              VALUES (${RPC}, 'member')`.execute(db);

    await ruleObjects(db, RES);
    extApp = new Hono();
    extApp.use('/ext/*', sessionPrefetch(getAuth(), db));
    extApp.use('/ext/*', tenantMiddleware);
    extApp.use('/ext/*', extensionAuthGate(getAuth() as never, db));
    fx = workerFixtures(db, extApp);
    await fx.load(
      EXT,
      `export default {
        name: '${EXT}',
        actions: { greet: async (input) => ({ hello: input.name }) },
        async register() {},
      };`,
      {
        collections: [RES],
        actions: [{ name: 'greet', permission: { resource: RES }, input: { type: 'object' } }],
      },
    );
    invalidateActivationCache();
    await (await getEnforcer()).addPolicy(me.userId, '*', RES, 'execute');
    await invalidateUserPermCache(me.userId);

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      // A signed link of local storage names the instance's public address.
      const url = String(input instanceof Request ? input.url : input).replace(
        /^https?:\/\/[^/]+(?=\/files\/)/,
        ENGINE,
      );
      if (!url.startsWith(ENGINE)) return realFetch(input, init);
      const path = url.slice(ENGINE.length);
      sent.add(`${init?.method ?? 'GET'} ${path.split('?')[0]}`);
      const headers = new Headers(init?.headers);
      const cookie = headers.get('X-Test-Cookie');
      headers.delete('X-Test-Cookie');
      if (cookie) headers.set('cookie', cookie);
      return (path.startsWith('/ext/') ? extApp : app).request(path, { ...init, headers });
    }) as typeof fetch;
    client = signedIn(me.cookie);
    admin = signedIn(god);
    ownerId = (await client.collection(OWNERS).create({ name: 'Ana' })).id;
  }, 60_000);

  afterAll(async () => {
    globalThis.fetch = realFetch;
    await fx?.stop();
    if (!db) return;
    await forgetRuleObjects(db, RES);
    invalidateActivationCache();
    await sql`DELETE FROM zv_extension_registry WHERE name = ${EXT}`.execute(db);
    await sql`DELETE FROM zvd_permissions WHERE v2 = ${RES} OR v0 = ${me?.userId ?? ''}`.execute(
      db,
    );
    await asEveryTenant(db, sql`DELETE FROM zv_edge_functions WHERE name = ${FN}`);
    await asEveryTenant(db, sql`DELETE FROM zvd_rpc_functions WHERE function_name = ${RPC}`);
    await sql`DROP FUNCTION IF EXISTS ${sql.raw(`"${RPC}"`)}(int)`.execute(db);
    await dropTestCollection(db, COLL);
    await dropTestCollection(db, OWNERS);
  });

  it('records: one, many, expanded, page after page', async () => {
    const one = await rows().create({ title: 'one', n: 0, owner: ownerId });
    expect(await rows().update(one.id, { n: 1 })).toMatchObject({ title: 'one', n: 1 });
    expect(
      (await rows().get(one.id, { fields: ['title', 'owner'], expand: ['owner'] })).owner_expanded,
    ).toMatchObject({ name: 'Ana' });
    const listed = await rows().list({ filter: { id: one.id }, expand: ['owner'], count: 'none' });
    expect(listed.records[0]!.owner_expanded).toMatchObject({ name: 'Ana' });
    expect(listed.pagination.total).toBeUndefined();

    const made = await rows().createMany(
      Array.from({ length: 7 }, (_, i) => ({ title: `m${i}`, n: 10 + i })),
    );
    expect(made.created).toBe(7);
    const ids = made.records.map((r) => r.id as string);
    expect((await rows().updateMany(ids.map((id) => ({ id, title: 'many' })))).updated).toBe(7);

    const seen: number[] = [];
    for await (const r of rows().all({ filter: { title: 'many' }, limit: 3 })) seen.push(r.n);
    expect(seen.sort()).toEqual([10, 11, 12, 13, 14, 15, 16]);
    expect((await rows().aggregate({ fn: ['count'], filter: { title: 'many' } })).data).toEqual([
      { group: {}, values: { count: 7 } },
    ]);

    expect((await rows().deleteMany(ids)).deleted).toBe(7);
    expect(await status(rows().get(ids[0]!))).toBe(404);
    await rows().delete(one.id);
    expect(await status(rows().get(one.id))).toBe(404);
  });

  it('records: by a unique key, and several collections at once', async () => {
    const owners = client.collection(OWNERS);
    const first = await owners.upsert({ code: 'K 1', name: 'Dan' }, { on: 'code' });
    const again = await owners.upsert({ code: 'K 1', name: 'Dana' }, { on: 'code' });
    expect(again).toMatchObject({ id: first.id, name: 'Dana' });
    const many = await owners.upsertMany([{ code: 'K 1' }, { code: 'K2', name: 'Eva' }], {
      on: ['code'],
    });
    expect(many).toMatchObject({ created: 1, updated: 1, records: [{ name: 'Dana' }, {}] });

    const { results } = await client.batch([
      { op: 'upsert', collection: OWNERS, on: ['code'], data: { code: 'K3' }, as: 'owner' },
      { op: 'create', collection: COLL, data: { title: 'b', owner: { $ref: 'owner' } }, as: 'r' },
      { op: 'update', collection: COLL, id: { $ref: 'r' }, data: { n: 5 } },
      { op: 'delete', collection: OWNERS, id: many.records[1]!.id },
    ]);
    expect(results.map((r) => r.status)).toEqual([201, 201, 200, 200]);
    expect(results[2]!.record).toMatchObject({ n: 5, owner: results[0]!.record.id });
    expect(results[3]!.record).toEqual({ success: true, id: many.records[1]!.id });
    const refused = client.batch([
      { op: 'delete', collection: OWNERS, id: first.id },
      { op: 'create', collection: COLL, data: {} },
    ]);
    expect(await status(refused)).toBe(422);
    expect((await owners.get(first.id)).name).toBe('Dana');
    await client.batch([{ op: 'delete', collection: COLL, id: results[1]!.record.id }]);
  });

  it('records: a list by likeness goes page after page too', async () => {
    const near = await rows().createMany(
      Array.from({ length: 5 }, (_, i) => ({ title: 'v', n: i, embedding: [1, i / 10, 0] })),
    );
    const seen: number[] = [];
    const filter = { embedding: { near: { vector: encodeVector([1, 0, 0]) } } };
    for await (const r of rows().all({ filter, limit: 2 })) seen.push(r.n);
    expect(seen).toEqual([0, 1, 2, 3, 4]);
    await rows().deleteMany(near.records.map((r) => r.id as string));
  });

  it('records: as they were', async () => {
    const r = await rows().create({ title: 'before' });
    await Bun.sleep(20);
    const then = new Date().toISOString();
    await Bun.sleep(20);
    await rows().update(r.id, { title: 'after' });
    expect((await rows().getAsOf(r.id, then)).record.title).toBe('before');
    const list = await rows().list({ asOf: then });
    expect(list.records.find((x) => x.id === r.id)?.title).toBe('before');
  });

  it('history: list, read, revert, comments', async () => {
    const r = await rows().create({ title: 'first' });
    await rows().update(r.id, { title: 'second' });
    const { revisions, pagination } = await admin.revisions.list({
      collection: COLL,
      recordId: r.id,
    });
    expect(pagination.total).toBe(2);
    const first = revisions.find((v) => v.action === 'create')!;
    expect((await admin.revisions.get(first.id)).revision.data).toMatchObject({ title: 'first' });
    expect((await admin.revisions.revert(first.id)).record).toMatchObject({ title: 'first' });
    expect(await status(client.revisions.list())).toBe(403);

    const { comment } = await client.revisions.addComment(COLL, r.id, 'ok?');
    const { comments } = await client.revisions.comments(COLL, r.id);
    expect(comments).toMatchObject([{ id: comment.id, comment: 'ok?', user_id: me.userId }]);
    await client.revisions.deleteComment(comment.id);
    expect((await client.revisions.comments(COLL, r.id)).comments).toEqual([]);
  });

  it('runs an action, a database function, an edge function, a saved query', async () => {
    expect((await client.actions.list()).actions).toContainEqual(
      expect.objectContaining({ extension: EXT, name: 'greet' }),
    );
    expect(await client.actions.run(EXT, 'greet', { name: 'Ana' })).toEqual({ hello: 'Ana' });
    expect(await client.rpc<{ twice: number }>(RPC, { n: 21 })).toEqual([{ twice: 42 }]);
    expect(await client.functions.invoke(FN, { query: { a: '1' } })).toEqual({ q: { a: '1' } });
    expect(await client.functions.invoke(FN, { body: { a: 1 } })).toEqual({ got: { a: 1 } });
    expect(await status(client.functions.invoke('no-such-fn'))).toBe(404);

    const saved = await client.post('/api/saved-queries', {
      name: 'mine',
      collection: COLL,
      config: {},
    });
    queryId = (saved.query ?? saved).id;
    expect((await client.savedQueries.list(COLL)).queries.map((q) => q.id)).toContain(queryId);
    expect(await client.savedQueries.run(queryId, { limit: 1 })).toMatchObject({
      collection: COLL,
    });
    await client.delete(`/api/saved-queries/${queryId}`);
  });

  it('notifications, web push, devices', async () => {
    const add = async (title: string) =>
      (
        await asDefaultTenant(db, (t) =>
          t
            .insertInto('zv_notifications')
            .values({ user_id: me.userId, title, message: title } as never)
            .returning('id')
            .executeTakeFirstOrThrow(),
        )
      ).id as unknown as string;
    const [a, b] = [await add('a'), await add('b')];
    expect((await client.notifications.list()).stats).toEqual({ total: 2, unread: 2 });
    await client.notifications.markRead(a);
    expect((await client.notifications.get(a)).notification).toMatchObject({ is_read: true });
    const unread = await client.notifications.list({ unreadOnly: true, limit: 5 });
    expect(unread.notifications.map((n) => n.id)).toEqual([b]);
    await client.notifications.markUnread(a);
    await client.notifications.markAllRead();
    expect((await client.notifications.list()).stats.unread).toBe(0);
    await client.notifications.delete(a);
    await client.notifications.clearRead();
    expect((await client.notifications.list()).notifications).toEqual([]);

    expect(await client.notifications.webPush.publicKey()).toBeNull();
    const endpoint = `https://push.example.com/${STAMP}`;
    const point = new Uint8Array(65).fill(1);
    point[0] = 4;
    const keys = {
      p256dh: Buffer.from(point).toString('base64url'),
      auth: Buffer.from(new Uint8Array(16)).toString('base64url'),
    };
    await client.notifications.webPush.subscribe({ toJSON: () => ({ endpoint, keys }) });
    const mine = await client.notifications.webPush.list();
    expect(mine.subscriptions).toMatchObject([{ endpoint }]);
    await client.notifications.webPush.unsubscribe(endpoint);

    const { devices } = client.notifications;
    await devices.add({ token: `t-${STAMP}`, platform: 'fcm', device_name: 'phone' });
    const { tokens } = await devices.list();
    expect(tokens).toMatchObject([{ platform: 'fcm', device_name: 'phone' }]);
    await devices.remove(tokens[0]!.id);
    expect((await devices.list()).tokens).toEqual([]);
  });

  it('files: up, down, resized, moved, in folders, in parts', async () => {
    const { folder } = await client.storage.folders.create('sdk');
    expect((await client.storage.folders.update(folder.id, { name: 'sdk 2' })).folder.name).toBe(
      'sdk 2',
    );
    expect((await client.storage.folders.list()).folders.map((f) => f.id)).toContain(folder.id);

    const png = await new Bun.Image(
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        'base64',
      ),
    )
      .resize(8, 8, { fit: 'fill' })
      .png()
      .bytes();
    const { file } = await client.storage.upload(
      new File([png as unknown as BlobPart], 'dot.png', { type: 'image/png' }),
      folder.id,
    );
    expect((await client.storage.list(folder.id)).files).toHaveLength(1);
    expect((await client.storage.get(file.id)).file.id).toBe(file.id);
    expect((await client.storage.signedUrl(file.id)).expires_in).toBe(3600);
    const bytes = new Uint8Array(await (await client.storage.download(file.id)).arrayBuffer());
    expect(Buffer.compare(bytes, png)).toBe(0);
    const small = await client.storage.image(file.id, { width: 4, format: 'webp' });
    expect(small.type).toBe('image/webp');
    expect(client.storage.imageUrl(file.id, { width: 4, height: 2, fit: 'stretch' })).toBe(
      `${ENGINE}/api/storage/${file.id}/transform?w=4&h=2&fit=stretch`,
    );
    await client.storage.rename(file.id, 'point.png');
    await client.storage.move(file.id, null);
    expect((await client.storage.setVisibility(file.id, 'personal')).file).toMatchObject({
      original_name: 'point.png',
      folder_id: null,
    });
    expect((await client.storage.quota()).used_bytes).toBeGreaterThan(0);
    await client.storage.delete(file.id);
    await client.storage.folders.delete(folder.id);

    const big = new File([new Uint8Array(8 * 1024 * 1024 + 1)], 'big.txt', { type: 'text/plain' });
    const parts = await client.storage.upload(big);
    await client.storage.delete(parts.file.id);
  });

  it('the account: profile, password, second factor, export, erasure', async () => {
    const mine = await createMemberSession(app, db);
    let token: string | null = null;
    let asked = '';
    let secret = '';
    const c: ZveltioClient = createZveltioClient({
      baseUrl: ENGINE,
      onSessionToken: (t) => {
        token = t;
      },
      onStepUpRequired: (action) => {
        asked = action;
        return c.auth.stepUp(action, totpCode(secret));
      },
    });
    await c.auth.login(mine.email, PASSWORD);
    expect(token).not.toBeNull();
    expect((await c.auth.me()).user).toMatchObject({ id: mine.userId, email: mine.email });
    expect((await c.auth.updateMe({ name: 'New name' })).user.name).toBe('New name');
    expect((await c.auth.exportMe()).exported_at).toBeString();
    await c.auth.changePassword(PASSWORD, 'Another-Pass-99');
    expect((await c.auth.session()).user.id).toBe(mine.userId);
    expect((await c.tenants.mine()).tenants.map((t) => t.id)).toEqual([DEFAULT_TENANT_ID]);

    const { totpURI, backupCodes } = await c.auth.twoFactor.enable('Another-Pass-99');
    secret = totpURI;
    await c.auth.twoFactor.verifyTotp(totpCode(totpURI));
    expect(backupCodes.length).toBeGreaterThan(0);
    const fresh = await c.auth.twoFactor.newBackupCodes('Another-Pass-99');
    expect(asked).toBe('factor.backup-codes.regenerate');
    expect(fresh.backupCodes).not.toEqual(backupCodes);
    await c.auth.logout();
    expect(token).toBeNull();
  });

  it('sign-in: links, providers, reset, invitation', async () => {
    const c = createZveltioClient({ baseUrl: ENGINE });
    expect((await c.auth.providers()).providers).toBeArray();
    // Nothing is configured here, so each route says why not. SSO is off: its path
    // is the one the App's sign-in page posts to.
    const answer = (p: Promise<unknown>) =>
      p.then(
        () => 'ok',
        (e: { status: number; code?: string; message: string }) =>
          `${e.status} ${e.code ?? e.message}`,
      );
    expect({
      social: await answer(c.auth.loginWithProvider('google', '/')),
      sso: await answer(c.auth.loginWithSso('none', '/')),
      link: await answer(c.auth.sendLoginLink(me.email, '/')),
      forgot: await answer(c.auth.requestPasswordReset(me.email, '/reset')),
      confirm: await answer(c.auth.sendVerificationEmail(me.email, '/')),
      reset: await answer(c.auth.resetPassword('no-such-token', 'Whatever-123')),
      backup: await answer(c.auth.twoFactor.verifyBackupCode('x')),
      totp: await answer(c.auth.twoFactor.verifyTotp('000000')),
    }).toEqual({
      social: '404 PROVIDER_NOT_FOUND',
      sso: '404 not_found',
      link: '503 email_not_configured',
      forgot: '503 email_not_configured',
      confirm: '503 email_not_configured',
      reset: '400 INVALID_TOKEN',
      backup: '401 INVALID_TWO_FACTOR_COOKIE',
      totp: '401 INVALID_TWO_FACTOR_COOKIE',
    });

    const raw = `sdk-invite-${STAMP}-${'x'.repeat(32)}`;
    const email = `sdk-invited-${STAMP}@test.local`;
    await asDefaultTenant(db, (t) =>
      t
        .insertInto('zv_invitations')
        .values({
          email,
          name: 'Invited',
          role: 'member',
          token: hashInvitationToken(raw),
          expires_at: new Date(Date.now() + 60_000),
          // An invitation is worth what its author is (ADR 0105).
          invited_by: sql`(SELECT id FROM "user" WHERE role = 'god' LIMIT 1)`,
          tenant_id: DEFAULT_TENANT_ID,
        } as never)
        .execute(),
    );
    expect(await c.auth.invitation(raw)).toMatchObject({ email, role: 'member' });
    await c.auth.acceptInvitation({ token: raw, password: 'Quince-4821-orchard' });
    const invited = createZveltioClient({ baseUrl: ENGINE, onSessionToken: () => {} });
    await invited.auth.login(email, 'Quince-4821-orchard');
    await invited.auth.deleteMe('Quince-4821-orchard');
    expect(invited.getSessionToken()).toBeNull();
    expect(await status(invited.auth.login(email, 'Quince-4821-orchard'))).toBe(401);
  });

  // Only that the methods name real routes (the last test reads the paths): what
  // the routes do has its own files.
  it('unit shares and own keys name their routes', async () => {
    await status(admin.tenants.shares.list(DEFAULT_TENANT_ID));
    await status(client.tenants.shares.sharedWithMe(DEFAULT_TENANT_ID));
    await status(client.tenants.shares.put(DEFAULT_TENANT_ID, {} as never));
    await status(client.tenants.shares.remove(DEFAULT_TENANT_ID, crypto.randomUUID()));
    await status(client.auth.apiKeys.list());
    await status(client.auth.apiKeys.create({} as never));
    await status(client.auth.apiKeys.revoke(crypto.randomUUID()));
  });

  it('every group is the client’s, or says why not', () => {
    const named = [...APP_GROUPS, ...Object.keys(OTHER_GROUPS)].sort();
    expect(named.filter((g, i) => named.indexOf(g) !== i)).toEqual([]);
    const groups = new Set([...Object.keys(API_GROUPS), 'invitations']);
    expect(named).toEqual([...groups].sort());
  });

  it('every route of an app’s group is called by a method, or says why not', () => {
    const routes = app.routes
      .filter((r) => !r.path.includes('*') && APP_GROUPS.includes(r.path.split('/')[2] ?? ''))
      .map((r) => ({
        name: `${r.method} ${r.path}`,
        method: r.method,
        path: new RegExp(`^${r.path.replace(/:[^/]+/g, '[^/]+')}$`),
      }));
    // The first route that answers a request is the one it reached.
    const reached = new Set<string>();
    const nowhere: string[] = [];
    for (const call of sent) {
      const [method, path] = call.split(' ') as [string, string];
      if (!APP_GROUPS.includes(path.split('/')[2] ?? '') || !path.startsWith('/api/')) continue;
      const to = routes.find(
        (r) => (r.method === method || r.method === 'ALL') && r.path.test(path),
      );
      if (to) reached.add(to.name);
      else nowhere.push(call);
    }
    const reason = (name: string) =>
      name in NOT_IN_CLIENT ||
      Object.keys(NOT_IN_CLIENT).some(
        (k) => k.startsWith('* ') && name.split(' ')[1]!.startsWith(k.slice(2, -1)),
      );
    const names = [...new Set(routes.map((r) => r.name))];
    expect(names.length).toBeGreaterThan(80);
    expect({
      nowhere,
      withoutMethodOrReason: names.filter((n) => !reached.has(n) && !reason(n)),
      staleReason: Object.keys(NOT_IN_CLIENT).filter(
        (k) => !k.startsWith('* ') && !names.includes(k),
      ),
    }).toEqual({ nowhere: [], withoutMethodOrReason: [], staleReason: [] });
  });
});
