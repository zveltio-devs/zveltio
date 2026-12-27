export const total = (lines: { price: number }[]) => lines.reduce((sum, l) => sum + l.price, 0);
