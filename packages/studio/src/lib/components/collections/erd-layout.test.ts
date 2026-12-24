import { describe, expect, it } from 'vitest';
import {
  BODY_PAD,
  BORDER,
  boundsOf,
  cardHeight,
  edgePath,
  forceLayout,
  gridLayout,
  HEAD_H,
  NODE_W,
  ROW_H,
} from './erd-layout.js';

const card = (name: string, n: number) => ({
  name,
  fields: Array.from({ length: n }, (_, i) => ({ name: `f${i}` })),
});
const ends = (d: string) => {
  const p = d.match(/-?[\d.]+/g)!.map(Number);
  return { x1: p[0], y1: p[1], x2: p[6], y2: p[7] };
};

describe('schema diagram layout', () => {
  it('leaves room for the header and the lines under the fields, so rows of cards do not overlap', () => {
    const cards = [card('a', 20), card('b', 1), card('c', 1), card('d', 1)];
    const boxes = gridLayout(cards, {});
    const a = boxes.get('a')!;
    const below = [...boxes.values()].filter((b) => b.y > a.y);
    expect(below.length).toBeGreaterThan(0);
    for (const b of below) expect(b.y).toBeGreaterThanOrEqual(a.y + cardHeight(cards[0]));
  });

  it('keeps a card where the user put it', () => {
    expect(gridLayout([card('a', 1)], { a: { x: -300, y: 7 } }).get('a')).toMatchObject({
      x: -300,
      y: 7,
    });
  });

  it('leaves from the field that holds the relation', () => {
    const c = card('a', 3);
    const d = edgePath(c, { x: 0, y: 0, height: 0 }, { x: 900, y: 0, height: 0 }, 'f2');
    expect(ends(d).y1).toBe(BORDER + HEAD_H + BODY_PAD + 2.5 * ROW_H);
  });

  it('joins the sides that face each other', () => {
    const c = card('a', 1);
    const near = { x: 0, y: 0, height: 0 };
    const far = { x: 900, y: 0, height: 0 };
    expect(ends(edgePath(c, near, far, 'f0'))).toMatchObject({ x1: NODE_W, x2: 900 });
    expect(ends(edgePath(c, far, near, 'f0'))).toMatchObject({ x1: 900, x2: NODE_W });
  });

  it('goes around the right side for cards in one column and for a self relation', () => {
    const c = card('a', 1);
    const box = { x: 100, y: 0, height: 0 };
    expect(ends(edgePath(c, box, box, 'f0'))).toMatchObject({ x1: 100 + NODE_W, x2: 100 + NODE_W });
  });

  it('holds cards moved left of or above the origin', () => {
    const b = boundsOf([
      { x: -500, y: -200, height: 100 },
      { x: 300, y: 50, height: 100 },
    ]);
    expect(b.x).toBeLessThan(-500);
    expect(b.y).toBeLessThan(-200);
    expect(b.x + b.w).toBeGreaterThan(300 + NODE_W);
    expect(b.y + b.h).toBeGreaterThan(150);
  });

  it('arranges related collections close together and covers none', () => {
    const cards = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((n, i) => card(n, (i * 5) % 14));
    const links = [
      { source_collection: 'a', target_collection: 'h' },
      { source_collection: 'c', target_collection: 'c' },
      { source_collection: 'b', target_collection: 'gone' },
    ];
    const at = forceLayout(cards, links);
    const boxes = [...gridLayout(cards, at).values()];
    for (const p of boxes)
      for (const q of boxes)
        if (p !== q)
          expect(
            p.x + NODE_W <= q.x ||
              q.x + NODE_W <= p.x ||
              p.y + p.height <= q.y ||
              q.y + q.height <= p.y,
          ).toBe(true);
    const far = (n: string) => Math.hypot(at.a.x - at[n].x, at.a.y - at[n].y);
    const mean = ['b', 'c', 'd', 'e', 'f', 'g'].reduce((sum, n) => sum + far(n), 0) / 6;
    expect(far('h')).toBeLessThan(mean);
    // Groups with nothing between them do not drift off the screen.
    expect(boundsOf(boxes).w).toBeLessThan(3000);
    expect(boundsOf(boxes).h).toBeLessThan(3000);
  });
});
