export const total = (lines: { price: number }[]) =>
  lines.reduce((sum, l) => sum + Number(l.price), 0);
