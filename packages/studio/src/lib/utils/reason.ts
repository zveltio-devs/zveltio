/** What a failed request says about itself, or `fallback` when it says nothing. */
export const reason = (err: unknown, fallback: string): string =>
  err instanceof Error && err.message ? err.message : fallback;
