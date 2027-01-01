import { describe, expect, it } from 'bun:test';
import {
  type AnchoredChain,
  type AnchorFile,
  cutWindow,
  judgeAnchor,
} from '../../lib/audit-anchor.js';

const h = (c: string) => c.repeat(64);
const anchored: AnchoredChain = {
  tenant_id: null,
  head: { seq: 5, hash: h('a') },
  genesis: { seq: 2, hash: h('g') },
};
const AT = 1_000_000;
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const genesis = { seq: 2, hash: h('g'), cut_ms: AT - 1 };

describe('judgeAnchor (ADR 0060 decision 5)', () => {
  it('the anchored entry still on the chain, unchanged, holds', () => {
    expect(
      judgeAnchor(anchored, { head: { seq: 9, hash: h('z') }, genesis, atAnchored: h('a') }, AT),
    ).toBe('ok');
  });

  it('a chain ending before the anchored entry is behind', () => {
    expect(
      judgeAnchor(anchored, { head: { seq: 4, hash: h('d') }, genesis, atAnchored: null }, AT),
    ).toBe('behind');
    expect(
      judgeAnchor(
        { ...anchored, genesis: null },
        { head: null, genesis: null, atAnchored: null },
        AT,
      ),
    ).toBe('behind');
  });

  it('a different entry at the anchored seq is changed', () => {
    expect(
      judgeAnchor(anchored, { head: { seq: 7, hash: h('z') }, genesis, atAnchored: h('b') }, AT),
    ).toBe('changed');
  });

  it('a genesis past the anchored entry covers it; one at it must match', () => {
    const at = (g: { seq: number; hash: string }, cut_ms = AT + DAY) =>
      judgeAnchor(
        anchored,
        { head: { seq: 8, hash: h('z') }, genesis: { ...g, cut_ms }, atAnchored: null },
        AT,
        AT + 2 * DAY,
      );
    expect(at({ seq: 6, hash: h('c') })).toBe('covered');
    expect(at({ seq: 5, hash: h('a') })).toBe('ok');
    expect(at({ seq: 5, hash: h('b') })).toBe('changed');
    // A cut row dated before the anchor cannot reach past the head it anchored.
    expect(at({ seq: 6, hash: h('c') }, AT - 1)).toBe('changed');
    // Past it, the entries are younger than the anchor: the purge cuts them a
    // day later at the earliest (an hour of slack), and never ahead of now.
    expect(at({ seq: 6, hash: h('c') }, AT)).toBe('changed');
    expect(at({ seq: 6, hash: h('c') }, AT + DAY - HOUR - 1)).toBe('changed');
    expect(at({ seq: 6, hash: h('c') }, AT + DAY - HOUR)).toBe('covered');
    expect(at({ seq: 6, hash: h('c') }, AT + 2 * DAY + HOUR)).toBe('covered');
    expect(at({ seq: 6, hash: h('c') }, AT + 2 * DAY + HOUR + 1)).toBe('changed');
    // A cut at or inside the anchored head is no younger entry: its date is not judged here.
    expect(at({ seq: 5, hash: h('a') }, AT)).toBe('ok');
  });

  it('a genesis moved back, gone or rewritten is genesis_changed', () => {
    const head = { seq: 9, hash: h('z') };
    for (const g of [
      null,
      { seq: 1, hash: h('g'), cut_ms: 0 },
      { seq: 2, hash: h('x'), cut_ms: 0 },
    ]) {
      expect(judgeAnchor(anchored, { head, genesis: g, atAnchored: h('a') }, AT)).toBe(
        'genesis_changed',
      );
    }
  });
});

describe("cutWindow: how long after an anchor a cut is the purge's", () => {
  const CUT = 400 * DAY;
  const file = (at: number, days?: number): AnchorFile => ({
    v: 1,
    at: new Date(at).toISOString(),
    chains: [{ tenant_id: null, head: { seq: 5, hash: h('a') }, genesis: null, days }],
  });
  const days = (anchors: AnchorFile[], now = 365) => cutWindow(null, CUT, anchors, now) / DAY;

  it('is the window the anchors of the day before the cut state', () => {
    expect(days([file(CUT - HOUR, 365), file(CUT - 5, 365)])).toBe(365);
  });

  it('is not shortened by an added anchor, nor by one of another day', () => {
    expect(days([file(CUT - HOUR, 365), file(CUT - 5, 1)])).toBe(365);
    expect(days([file(CUT - 2 * DAY, 1), file(CUT - 5, 365), file(CUT + DAY, 1)])).toBe(365);
  });

  it('follows the operator: a window shortened before the cut, or made longer after it', () => {
    expect(days([file(CUT - 10 * HOUR, 365), file(CUT - 5, 30)], 30)).toBe(30);
    expect(days([file(CUT - 5, 30)], 365)).toBe(30);
    expect(days([file(CUT - 5, 30)], 0)).toBe(30);
    expect(days([file(CUT - 5, 0)], 0)).toBe(Number.POSITIVE_INFINITY);
  });

  it("no cut is the purge's where no anchor precedes it", () => {
    expect(days([file(CUT - 4 * HOUR, 30)], 30)).toBe(Number.POSITIVE_INFINITY);
    expect(days([file(CUT - 30 * DAY, 30)], 30)).toBe(Number.POSITIVE_INFINITY);
  });

  it('anchors written before they stated a window hold it to a day', () => {
    expect(days([file(CUT - 5)])).toBe(1);
    expect(days([])).toBe(1);
  });
});
