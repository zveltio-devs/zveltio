import { describe, expect, it } from 'vitest';
import { banBody, isBarred } from './ban.js';

const now = Date.parse('2026-12-04T12:00:00Z');

describe('isBarred', () => {
  it('permanent ban is barred', () =>
    expect(isBarred({ banned: true, banned_until: null }, now)).toBe(true));
  it('running ban is barred', () =>
    expect(isBarred({ banned: true, banned_until: '2026-12-05T00:00:00Z' }, now)).toBe(true));
  it('lapsed ban is not', () =>
    expect(isBarred({ banned: true, banned_until: '2026-12-01T00:00:00Z' }, now)).toBe(false));
  it('not banned is not', () =>
    expect(isBarred({ banned: false, banned_until: null }, now)).toBe(false));
});

describe('banBody', () => {
  it('permanent without reason is empty', () =>
    expect(banBody(true, '', '  ', now)).toEqual({ body: {} }));
  it('sends until as ISO and a trimmed reason', () => {
    const r = banBody(false, '2026-12-05T10:00', ' stolen ', now);
    expect(r).toEqual({
      body: { until: new Date('2026-12-05T10:00').toISOString(), reason: 'stolen' },
    });
  });
  it('refuses a past or empty end', () => {
    expect(banBody(false, '2026-12-01T10:00', '', now)).toEqual({ error: 'past' });
    expect(banBody(false, '', '', now)).toEqual({ error: 'invalid' });
  });
  it('caps the reason at 500', () => {
    const r = banBody(true, '', 'x'.repeat(600), now);
    expect('body' in r && r.body.reason?.length).toBe(500);
  });
});
