/**
 * How long a session lives: the `session_expiry_hours` setting (lib/tuning.ts),
 * for every sign-in method, new sessions and open ones alike.
 *
 * Better Auth takes the length as a constant when it is built. Two of its parts
 * are read per request and follow the setting here: `sessionConfig` (renewal and
 * the cookie's max-age) and the three lookups that find a session. The third, the
 * length a new session is written with, is its `session.create.before` hook
 * (lib/auth.ts, `withinSetting`).
 *
 * An open session is judged where it is READ, not rewritten when the setting is:
 * with Valkey the sessions have no table to update, and an instance that has not
 * yet read the new value would renew one to the old length behind the update.
 */

import type { AuthContext } from 'better-auth';
import { tuning } from './tuning.js';

const seconds = () => tuning('session_expiry_hours') * 3600;

/** The session, ending at most one setting's length after it was last renewed. Never later than stored. */
export function withinSetting<S extends { expiresAt: Date; updatedAt: Date }>(session: S): S {
  const until = new Date(session.updatedAt).getTime() + seconds() * 1000;
  return until < new Date(session.expiresAt).getTime()
    ? { ...session, expiresAt: new Date(until) }
    : session;
}

export function followSessionSetting(ctx: Pick<AuthContext, 'sessionConfig' | 'internalAdapter'>) {
  Object.defineProperties(ctx.sessionConfig, {
    expiresIn: { get: seconds },
    // A seventh: a day at the default 7 days, as Better Auth has it. Its fixed
    // day would never renew a session shorter than that.
    updateAge: { get: () => seconds() / 7 },
  });
  const store = ctx.internalAdapter;
  const { findSession, findSessions, listSessions } = store;
  store.findSession = async (token) => {
    const found = await findSession(token);
    return found && { ...found, session: withinSetting(found.session) };
  };
  store.findSessions = async (tokens, options) => {
    const found = (await findSessions(tokens, options)).map((s) => ({
      ...s,
      session: withinSetting(s.session),
    }));
    return options?.onlyActiveSessions
      ? found.filter((s) => s.session.expiresAt > new Date())
      : found;
  };
  store.listSessions = async (userId, options) =>
    (await listSessions(userId, options)).map(withinSetting);
}
