/**
 * Where the schema diagram puts its cards and how it joins them.
 *
 * The sizes here are the card's real ones: the page draws a header, a field
 * row and the lines under the fields at exactly these heights, so an edge can
 * leave from the field that holds the relation and a card never covers the
 * next one.
 */
export const NODE_W = 240;
export const HEAD_H = 52;
export const ROW_H = 22;
/** Space above the first row and below the last one. */
export const BODY_PAD = 4;
/** The card's own border. */
export const BORDER = 2;
/** Fields a card lists before it says how many more there are. */
export const MAX_ROWS = 12;

const GAP_X = 80;
const GAP_Y = 60;
const MARGIN = 40;

export type Card = { name: string; is_system?: boolean; fields: { name: string }[] };
export type Box = { x: number; y: number; height: number };
export type Point = { x: number; y: number };

/** Header, listed fields, "n more" and, on a collection of the user's own, "add field". */
export function cardHeight(c: Card): number {
  const rows =
    Math.min(c.fields.length, MAX_ROWS) +
    (c.fields.length > MAX_ROWS ? 1 : 0) +
    (c.is_system ? 0 : 1);
  return BORDER * 2 + HEAD_H + BODY_PAD * 2 + rows * ROW_H;
}

/** A grid in the given order; a card the user moved stays where they put it. */
export function gridLayout(cards: Card[], moved: Record<string, Point>): Map<string, Box> {
  const cols = Math.max(1, Math.ceil(Math.sqrt(cards.length * 1.6)));
  const boxes = new Map<string, Box>();
  let y = MARGIN;
  for (let start = 0; start < cards.length; start += cols) {
    const row = cards.slice(start, start + cols);
    row.forEach((c, i) => {
      const at = moved[c.name] ?? { x: MARGIN + i * (NODE_W + GAP_X), y };
      boxes.set(c.name, { x: at.x, y: at.y, height: cardHeight(c) });
    });
    y += Math.max(...row.map(cardHeight)) + GAP_Y;
  }
  return boxes;
}

/** The middle of a field's row; a field past the listed ones answers the "n more" row. */
function rowY(card: Card, box: Box, field: string | undefined): number {
  const at = card.fields.findIndex((f) => f.name === field);
  if (at < 0) return box.y + BORDER + HEAD_H / 2;
  return box.y + BORDER + HEAD_H + BODY_PAD + (Math.min(at, MAX_ROWS) + 0.5) * ROW_H;
}

/**
 * From the field that holds the relation to the header of the collection it
 * points at, by the sides that face each other. Cards one above the other, and
 * a collection that points at itself, are joined around their right side.
 */
export function edgePath(card: Card, from: Box, to: Box, field: string | undefined): string {
  const y1 = rowY(card, from, field);
  const y2 = to.y + BORDER + HEAD_H / 2;
  const right = to.x >= from.x + NODE_W;
  const left = to.x + NODE_W <= from.x;
  const x1 = left ? from.x : from.x + NODE_W;
  const x2 = right ? to.x : to.x + NODE_W;
  const bend = right || left ? Math.max(40, Math.abs(x2 - x1) / 2) : 60;
  const c1 = left ? x1 - bend : x1 + bend;
  const c2 = right ? x2 - bend : x2 + bend;
  return `M ${x1} ${y1} C ${c1} ${y1}, ${c2} ${y2}, ${x2} ${y2}`;
}

/** The rectangle around every card, with room for the edges that bend outside it. */
export function boundsOf(boxes: Iterable<Box>): { x: number; y: number; w: number; h: number } {
  const all = [...boxes];
  if (all.length === 0) return { x: 0, y: 0, w: 800, h: 600 };
  const x = Math.min(...all.map((b) => b.x)) - MARGIN;
  const y = Math.min(...all.map((b) => b.y)) - MARGIN;
  return {
    x,
    y,
    w: Math.max(...all.map((b) => b.x + NODE_W)) + MARGIN * 2 - x,
    h: Math.max(...all.map((b) => b.y + b.height)) + MARGIN - y,
  };
}

/**
 * Related collections close together, the rest spread around them
 * (Fruchterman–Reingold), and no card over another. It starts from the grid,
 * not from where the cards stand, so asking twice answers the same picture.
 */
export function forceLayout(
  cards: Card[],
  relations: { source_collection: string; target_collection: string }[],
): Record<string, Point> {
  if (cards.length === 0) return {};
  const grid = gridLayout(cards, {});
  const nodes = cards.map((c) => {
    const { x, y, height } = grid.get(c.name) as Box;
    return { name: c.name, x, y, height, vx: 0, vy: 0 };
  });
  const byName = new Map(nodes.map((n) => [n.name, n]));
  const links = relations.flatMap((r) => {
    const a = byName.get(r.source_collection);
    const b = byName.get(r.target_collection);
    return a && b && a !== b ? [{ a, b }] : [];
  });
  const area = nodes.reduce((sum, n) => sum + (NODE_W + GAP_X) * (n.height + GAP_Y), 0);
  const k = Math.sqrt(area / nodes.length);

  for (let step = 0, temp = k; step < 200; step++, temp *= 0.95) {
    const midX = nodes.reduce((sum, n) => sum + n.x, 0) / nodes.length;
    const midY = nodes.reduce((sum, n) => sum + n.y, 0) / nodes.length;
    for (const a of nodes) {
      // A pull to the middle, or collections with no relation between them drift apart.
      a.vx = midX - a.x;
      a.vy = midY - a.y;
      for (const b of nodes) {
        if (a === b) continue;
        const dx = a.x - b.x;
        const dy = a.y - b.y;
        const squared = Math.max(1, dx * dx + dy * dy);
        a.vx += (dx * k * k) / squared;
        a.vy += (dy * k * k) / squared;
      }
    }
    for (const { a, b } of links) {
      const dx = a.x - b.x;
      const dy = a.y - b.y;
      const pull = Math.hypot(dx, dy) / k;
      a.vx -= dx * pull;
      a.vy -= dy * pull;
      b.vx += dx * pull;
      b.vy += dy * pull;
    }
    for (const n of nodes) {
      const speed = Math.hypot(n.vx, n.vy);
      if (speed === 0) continue;
      n.x += (n.vx / speed) * Math.min(speed, temp);
      n.y += (n.vy / speed) * Math.min(speed, temp);
    }
  }

  separate(nodes);
  const left = Math.min(...nodes.map((n) => n.x)) - MARGIN;
  const top = Math.min(...nodes.map((n) => n.y)) - MARGIN;
  return Object.fromEntries(
    nodes.map((n) => [n.name, { x: Math.round(n.x - left), y: Math.round(n.y - top) }]),
  );
}

/** Places cards from the top down; one that would cover another moves below it. */
function separate(nodes: Box[]): void {
  const placed: Box[] = [];
  for (const n of [...nodes].sort((a, b) => a.y - b.y)) {
    // A move can land on another card, so look again until nothing is in the way.
    for (let hit = covering(n, placed); hit; hit = covering(n, placed)) {
      n.y = hit.y + hit.height + GAP_Y;
    }
    placed.push(n);
  }
}

function covering(n: Box, placed: Box[]): Box | undefined {
  return placed.find(
    (p) =>
      Math.abs(p.x - n.x) < NODE_W + GAP_X / 2 &&
      n.y < p.y + p.height + GAP_Y / 2 &&
      p.y < n.y + n.height + GAP_Y / 2,
  );
}
