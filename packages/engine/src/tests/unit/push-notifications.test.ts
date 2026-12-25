/**
 * Mobile push (`lib/push-notifications.ts`): FCM HTTP v1 and APNS.
 *
 * The provider is a stubbed `fetch`, the token table a `CannedDb`; the keys are
 * real, so what is signed is checked as the provider would. One case sends to a
 * real server that speaks HTTP/2 only, as Apple's do.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createSecureServer } from 'node:http2';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Database } from '../../db/index.js';
import {
  _resetPushTokensForTests,
  _setPushRetryDelaysForTests,
  sendPushToUser,
  sendPushToUsers,
} from '../../lib/push-notifications.js';
import { CannedDb } from './fixtures/canned-db.js';

const TOKENS_RE = /select .* from "zvd_push_tokens"/i;
const DELETE_RE = /delete from "zvd_push_tokens"/i;
const GOOGLE = 'https://oauth2.googleapis.com/token';
const ENV_KEYS = [
  'FCM_SERVICE_ACCOUNT',
  'APNS_KEY',
  'APNS_KEY_ID',
  'APNS_TEAM_ID',
  'APNS_BUNDLE_ID',
  'APNS_PRODUCTION',
];

const EC = { name: 'ECDSA', namedCurve: 'P-256' } as const;
const RSA = {
  name: 'RSASSA-PKCS1-v1_5',
  modulusLength: 2048,
  publicExponent: new Uint8Array([1, 0, 1]),
  hash: 'SHA-256',
} as const;
const ecKeys = await crypto.subtle.generateKey(EC, true, ['sign', 'verify']);
const rsaKeys = await crypto.subtle.generateKey(RSA, true, ['sign', 'verify']);

async function pem(key: CryptoKey): Promise<string> {
  const der = Buffer.from(await crypto.subtle.exportKey('pkcs8', key)).toString('base64');
  return `-----BEGIN PRIVATE KEY-----\n${der.replace(/.{64}/g, '$&\n')}\n-----END PRIVATE KEY-----\n`;
}
const ecPem = await pem(ecKeys.privateKey);
const rsaPem = await pem(rsaKeys.privateKey);

/** The claims of a JWT, once its signature is verified. */
async function claimsOf(jwt: string, key: CryptoKey, alg: 'EC' | 'RSA') {
  const [head, body, signature] = jwt.split('.') as [string, string, string];
  const ok = await crypto.subtle.verify(
    alg === 'EC' ? { name: 'ECDSA', hash: 'SHA-256' } : RSA.name,
    key,
    Buffer.from(signature, 'base64url'),
    new TextEncoder().encode(`${head}.${body}`),
  );
  expect(ok).toBe(true);
  return JSON.parse(Buffer.from(body, 'base64url').toString());
}

type Call = { url: string; init: RequestInit };
let calls: Call[];
/** What the providers answer, in order; Google's token endpoint is answered apart. */
let answers: (Response | Error)[];
let google: () => Response;
let saved: Record<string, string | undefined>;
const realFetch = globalThis.fetch;
let warn: ReturnType<typeof spyOn<Console, 'warn'>>;

beforeEach(() => {
  _resetPushTokensForTests();
  _setPushRetryDelaysForTests([]);
  calls = [];
  answers = [];
  google = () => Response.json({ access_token: 'ya29.test', expires_in: 3600 });
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    calls.push({ url: String(input), init });
    if (String(input) === GOOGLE) return google();
    const answer = answers.shift() ?? Response.json({});
    if (answer instanceof Error) throw answer;
    return answer;
  }) as unknown as typeof fetch;
  warn = spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  globalThis.fetch = realFetch;
  warn.mockRestore();
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

function useFcm(): void {
  process.env.FCM_SERVICE_ACCOUNT = JSON.stringify({
    type: 'service_account',
    project_id: 'my-app',
    client_email: 'push@my-app.iam.gserviceaccount.com',
    private_key: rsaPem,
  });
}
function useApns(): void {
  process.env.APNS_KEY = ecPem;
  process.env.APNS_KEY_ID = 'ABC1234567';
  process.env.APNS_TEAM_ID = 'TEAM123456';
  process.env.APNS_BUNDLE_ID = 'com.example.app';
}

function dbWith(platform: string, token = 'dev1'): CannedDb {
  const db = new CannedDb();
  db.when(TOKENS_RE, [{ id: 't1', token, platform }]);
  db.when(DELETE_RE, []);
  return db;
}
const send = (db: CannedDb, extra: { badge?: number; data?: Record<string, string> } = {}) =>
  sendPushToUser(db.kysely as unknown as Database, 'u1', { title: 'hi', body: 'b', ...extra });
const auth = (c: Call | undefined) => (c?.init.headers as Record<string, string>)?.Authorization;
const sends = () => calls.filter((c) => c.url !== GOOGLE);
const warned = (text: string) => warn.mock.calls.some((c) => String(c[0]).includes(text));
/** The stale-token DELETE is not awaited by the send. */
const deleted = async (db: CannedDb) => {
  await new Promise((r) => setTimeout(r, 25));
  return db.executed(DELETE_RE).flatMap((q) => q.parameters);
};

describe('sendPushToUser, FCM', () => {
  it('signs in with the service account and sends through the HTTP v1 API', async () => {
    useFcm();
    expect(await send(dbWith('fcm'), { data: { url: '/orders/1' } })).toEqual({
      sent: 1,
      failed: 0,
    });

    const form = new URLSearchParams(String(calls[0]!.init.body));
    expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
    const claims = await claimsOf(form.get('assertion')!, rsaKeys.publicKey, 'RSA');
    expect(claims).toMatchObject({
      iss: 'push@my-app.iam.gserviceaccount.com',
      aud: GOOGLE,
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
    });
    expect(claims.exp - claims.iat).toBe(3600);

    expect(calls[1]!.url).toBe('https://fcm.googleapis.com/v1/projects/my-app/messages:send');
    expect(auth(calls[1])).toBe('Bearer ya29.test');
    expect(JSON.parse(String(calls[1]!.init.body)).message).toMatchObject({
      token: 'dev1',
      notification: { title: 'hi', body: 'b' },
      data: { url: '/orders/1' },
    });
  });

  it('sends the "web" platform through FCM too', async () => {
    useFcm();
    expect((await send(dbWith('web'))).sent).toBe(1);
    expect(sends()[0]!.url).toContain('fcm.googleapis.com');
  });

  it('asks Google once for a burst, and again when the token was refused', async () => {
    useFcm();
    const db = dbWith('fcm');
    const many = await sendPushToUsers(db.kysely as unknown as Database, ['u1', 'u2', 'u3'], {
      title: 'a',
      body: 'b',
    });
    expect(many).toEqual({ sent: 3, failed: 0 });
    expect(calls.length - sends().length).toBe(1);

    answers = [new Response('expired', { status: 401 })];
    expect((await send(db)).failed).toBe(1);
    expect((await send(db)).sent).toBe(1);
    expect(calls.length - sends().length).toBe(2);
    expect(await deleted(db)).toEqual([]);
  });

  it('sends nothing without a usable service account, and does not print it', async () => {
    expect(await send(dbWith('fcm'))).toEqual({ sent: 0, failed: 1 });
    process.env.FCM_SERVICE_ACCOUNT = 'AAAA:legacy-server-key';
    expect(await send(dbWith('fcm'))).toEqual({ sent: 0, failed: 1 });
    expect(calls).toEqual([]);
    expect(warned('FCM_SERVICE_ACCOUNT is not a service account key')).toBe(true);
    expect(warned('AAAA')).toBe(false);
  });

  it('keeps the device token when the failure is ours or the network', async () => {
    useFcm();
    for (const answer of [
      new Response('internal error', { status: 500 }),
      new Error('network down'),
      Response.json(
        { error: { status: 'INVALID_ARGUMENT', details: [{ errorCode: 'INVALID_ARGUMENT' }] } },
        { status: 400 },
      ),
      Response.json({ error: { details: [{ errorCode: 'SENDER_ID_MISMATCH' }] } }, { status: 403 }),
    ]) {
      answers = [answer];
      const db = dbWith('fcm');
      expect(await send(db)).toEqual({ sent: 0, failed: 1 });
      expect(await deleted(db)).toEqual([]);
    }
    expect(warned('[push:fcm] HTTP 500')).toBe(true);
    expect(warned('[push:fcm] request failed')).toBe(true);

    _resetPushTokensForTests();
    google = () => new Response('invalid_grant', { status: 400 });
    const db = dbWith('fcm');
    expect(await send(db)).toEqual({ sent: 0, failed: 1 });
    expect(await deleted(db)).toEqual([]);
  });

  it('sends again while the service is unavailable, and only then', async () => {
    _setPushRetryDelaysForTests([1, 1]);
    useFcm();
    const refused = Object.assign(new Error('refused'), { code: 'ConnectionRefused' });
    answers = [new Response('busy', { status: 503 }), refused];
    expect(await send(dbWith('fcm'))).toEqual({ sent: 1, failed: 0 });
    expect(sends()).toHaveLength(3);

    // Three tries at most.
    calls = [];
    answers = [500, 500, 500, 500].map((status) => new Response('', { status }));
    expect(await send(dbWith('fcm'))).toEqual({ sent: 0, failed: 1 });
    expect(sends()).toHaveLength(3);

    // A refusal stays one; a timeout may have been delivered.
    for (const answer of [
      new Response('', { status: 403 }),
      new DOMException('timed out', 'TimeoutError') as unknown as Error,
    ]) {
      calls = [];
      answers = [answer];
      expect(await send(dbWith('fcm'))).toEqual({ sent: 0, failed: 1 });
      expect(sends()).toHaveLength(1);
    }
  });

  it('asks Google again for a token when Google is unavailable, not when it refuses', async () => {
    _setPushRetryDelaysForTests([1]);
    useFcm();
    const replies = [new Response('', { status: 503 })];
    google = () => replies.shift() ?? Response.json({ access_token: 'late', expires_in: 3600 });
    expect(await send(dbWith('fcm'))).toEqual({ sent: 1, failed: 0 });

    _resetPushTokensForTests();
    calls = [];
    google = () => new Response('invalid_grant', { status: 400 });
    expect(await send(dbWith('fcm'))).toEqual({ sent: 0, failed: 1 });
    expect(calls).toHaveLength(1);
  });

  it('removes the device token FCM says is gone or malformed', async () => {
    useFcm();
    for (const [status, details] of [
      [404, [{ errorCode: 'UNREGISTERED' }]],
      [400, [{ errorCode: 'INVALID_ARGUMENT' }, { fieldViolations: [{ field: 'message.token' }] }]],
    ] as const) {
      answers = [Response.json({ error: { details } }, { status })];
      const db = dbWith('fcm');
      expect(await send(db)).toEqual({ sent: 0, failed: 1 });
      expect(await deleted(db)).toEqual(['t1']);
    }
  });

  it('says so when a dead token could not be removed', async () => {
    useFcm();
    answers = [
      Response.json({ error: { details: [{ errorCode: 'UNREGISTERED' }] } }, { status: 404 }),
    ];
    const db = new CannedDb();
    db.when(TOKENS_RE, [{ id: 't1', token: 'dead', platform: 'fcm' }]);
    db.fail(DELETE_RE, new Error('db offline'));
    expect(await send(db)).toEqual({ sent: 0, failed: 1 });
    await deleted(db);
    expect(warned('stale-token cleanup')).toBe(true);
  });
});

describe('sendPushToUser, APNS', () => {
  it('signs a token and sends to the production or the sandbox server', async () => {
    useApns();
    expect((await send(dbWith('apns', 'iosdev'), { badge: 3 })).sent).toBe(1);
    process.env.APNS_PRODUCTION = 'true';
    expect((await send(dbWith('apns', 'iosdev'))).sent).toBe(1);

    expect(calls.map((c) => c.url)).toEqual([
      'https://api.sandbox.push.apple.com/3/device/iosdev',
      'https://api.push.apple.com/3/device/iosdev',
    ]);
    expect((calls[0]!.init.headers as Record<string, string>)['apns-topic']).toBe(
      'com.example.app',
    );
    expect(JSON.parse(String(calls[0]!.init.body)).aps.badge).toBe(3);
    // One token for both: Apple refuses a provider that mints them too often.
    expect(auth(calls[0])).toBe(auth(calls[1]));
    const claims = await claimsOf(auth(calls[0])!.slice('bearer '.length), ecKeys.publicKey, 'EC');
    expect(claims.iss).toBe('TEAM123456');
  });

  it('reaches a server that speaks HTTP/2 only', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'zv-apns-'));
    const [key, crt] = [join(dir, 'k'), join(dir, 'c')];
    execFileSync(
      'openssl',
      // biome-ignore format: one command line
      ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
       '-keyout', key, '-out', crt, '-days', '1', '-subj', '/CN=localhost'],
      { stdio: 'ignore' },
    );
    const paths: unknown[] = [];
    const apple = createSecureServer(
      { key: readFileSync(key), cert: readFileSync(crt), allowHTTP1: false },
      (req, res) => {
        paths.push(req.url);
        req.resume().on('end', () => res.end());
      },
    );
    await new Promise<void>((done) => apple.listen(0, '127.0.0.1', done));
    try {
      useApns();
      const { port } = apple.address() as AddressInfo;
      globalThis.fetch = ((url: string, init: RequestInit) =>
        realFetch(`https://127.0.0.1:${port}${new URL(url).pathname}`, {
          ...init,
          keepalive: false,
          tls: { rejectUnauthorized: false },
        })) as unknown as typeof fetch;
      expect(await send(dbWith('apns', 'iosdev'))).toEqual({ sent: 1, failed: 0 });
      expect(paths).toEqual(['/3/device/iosdev']);
    } finally {
      apple.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('takes a key written on one line, its breaks as \\n', async () => {
    useApns();
    process.env.APNS_KEY = ecPem.replaceAll('\n', '\\n');
    expect((await send(dbWith('apns'))).sent).toBe(1);
  });

  it('sends nothing without its settings', async () => {
    expect(await send(dbWith('apns'))).toEqual({ sent: 0, failed: 1 });
    useApns();
    delete process.env.APNS_BUNDLE_ID;
    expect(await send(dbWith('apns'))).toEqual({ sent: 0, failed: 1 });
    expect(warned('APNS_BUNDLE_ID')).toBe(true);
    _resetPushTokensForTests();
    process.env.APNS_KEY = '-----BEGIN PRIVATE KEY-----\nnot-a-key\n-----END PRIVATE KEY-----';
    expect(await send(dbWith('apns'))).toEqual({ sent: 0, failed: 1 });
    expect(warned('JWT generation failed')).toBe(true);
    expect(calls).toEqual([]);
  });

  it('keeps the device token when the failure is ours or the network', async () => {
    useApns();
    for (const answer of [
      Response.json({ reason: 'InternalServerError' }, { status: 500 }),
      // A good token, sent to the wrong server or for the wrong app.
      Response.json({ reason: 'BadDeviceToken' }, { status: 400 }),
      Response.json({ reason: 'DeviceTokenNotForTopic' }, { status: 400 }),
      new Error('apns network down'),
    ]) {
      answers = [answer];
      const db = dbWith('apns');
      expect(await send(db)).toEqual({ sent: 0, failed: 1 });
      expect(await deleted(db)).toEqual([]);
    }
    expect(warned('[push:apns] HTTP 400: BadDeviceToken')).toBe(true);
    expect(warned('[push:apns] request failed')).toBe(true);
  });

  it('removes the device token Apple says is gone', async () => {
    useApns();
    answers = [Response.json({ reason: 'Unregistered' }, { status: 410 })];
    const db = dbWith('apns');
    expect(await send(db)).toEqual({ sent: 0, failed: 1 });
    expect(await deleted(db)).toEqual(['t1']);
  });
});
