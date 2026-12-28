import { sqlState } from './bun-sql-quirks.js';

const ATTEMPTS = 3;

/**
 * Run `transaction`, and run it again when PostgreSQL ended it to break a
 * deadlock (40P01). Nothing of it was applied, and the other side finishes once
 * its locks are gone, so running it again is safe, and is what PostgreSQL asks
 * of the one it ended. `transaction` must open its own: inside a caller's, the
 * whole of that is lost. A lock timeout (55P03) is not repeated: that is a long
 * holder, and waiting longer is what the bound forbids.
 */
export async function retryDeadlock<T>(what: string, transaction: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await transaction();
    } catch (err) {
      // `runStatements` wraps the driver's error and keeps it as the cause.
      const deadlock = sqlState(err) === '40P01' || sqlState((err as Error)?.cause) === '40P01';
      if (!deadlock || attempt === ATTEMPTS) throw err;
      console.warn(
        `[${what}] deadlock victim, nothing applied; running it again ` +
          `(attempt ${attempt + 1} of ${ATTEMPTS})`,
      );
    }
  }
}
