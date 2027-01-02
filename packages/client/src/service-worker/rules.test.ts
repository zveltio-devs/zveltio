import { describe, expect, it } from 'vitest';
import { answerKey, inWorkspace, keepsAnswer } from './rules.js';

const json = (headers: Record<string, string> = {}, status = 200) =>
  new Response('{}', { status, headers: { 'content-type': 'application/json', ...headers } });

describe('what the workspace keeps for when there is no connection', () => {
  it('keeps what a page read, and nothing that says who is signed in', () => {
    expect(keepsAnswer('GET', '/api/data/contacts', json())).toBe(true);
    expect(keepsAnswer('GET', '/api/me', json())).toBe(true);
    for (const path of ['/api/auth/get-session', '/api/admin/audit', '/api/me/api-keys', '/x'])
      expect(keepsAnswer('GET', path, json()), path).toBe(false);
  });

  it('keeps no write, no failure, no file and no answer marked no-store', () => {
    expect(keepsAnswer('POST', '/api/data/contacts', json())).toBe(false);
    expect(keepsAnswer('GET', '/api/data/contacts', json({}, 403))).toBe(true);
    for (const status of [401, 429, 500, 503])
      expect(keepsAnswer('GET', '/api/data/contacts', json({}, status)), `${status}`).toBe(false);
    expect(keepsAnswer('GET', '/api/storage/1', json({ 'content-type': 'image/png' }))).toBe(false);
    expect(keepsAnswer('GET', '/api/data/x', json({ 'cache-control': 'private, no-store' }))).toBe(
      false,
    );
  });

  it('keeps the answers of two units apart', () => {
    const url = 'https://a.test/api/data/contacts?limit=20';
    const north = answerKey(url, new Headers({ 'X-Tenant-Slug': 'north' }));
    expect(north).not.toBe(answerKey(url, new Headers({ 'X-Tenant-Slug': 'south' })));
    expect(answerKey(url, new Headers())).toBe(url);
  });

  it('is the workspace only, not a page whose address starts the same', () => {
    expect(inWorkspace('/app')).toBe(true);
    expect(inWorkspace('/app/data/contacts')).toBe(true);
    expect(inWorkspace('/apple')).toBe(false);
  });
});
