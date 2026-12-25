/**
 * Maintenance mode (`maintenance_mode`, lib/service-settings.ts): every request
 * to `/api/*` and `/ext/*` answers 503 with `Retry-After`, except an instance
 * administrator's session. An API key is refused whoever owns it: integrations
 * are what an operator wants quiet.
 *
 * Open to everyone: signing in, an extension's sign-in steps included (an
 * administrator has to get back in), the public settings (a page asks them whether to show the notice), health (a probe must
 * not restart the instance), and the god recovery, which has no session.
 *
 * Mounted after the tenant middleware: who administers the instance is asked in
 * the request's own unit; on `/ext/*` also after `extensionAuthGate`, which says
 * whether the route is public.
 */
import type { MiddlewareHandler } from 'hono';
import { offersSignIn } from '../lib/extensions/index.js';
import { problem } from '../lib/problem.js';
import { inMaintenance } from '../lib/service-settings.js';
import { requireInstanceAdmin } from '../lib/tenancy/index.js';
import { publicRouteRequest } from './extension-auth-gate.js';
import { requestSession } from './session-prefetch.js';

const RETRY_SECONDS = 60;
const OPEN =
  /^\/api\/(auth\/.*|health(\/.*)?|settings\/public|sign-in\/providers|permissions\/bootstrap)$/;

export function maintenanceGate(auth: Parameters<typeof requestSession>[1]): MiddlewareHandler {
  return async (c, next) => {
    if (!inMaintenance() || OPEN.test(c.req.path)) return next();
    const step = publicRouteRequest(c);
    if (step && offersSignIn(step.extName)) return next();
    const session = await requestSession(c, auth);
    if (session && (await requireInstanceAdmin(session.user.id))) return next();
    const refusal = problem(
      'maintenance',
      503,
      'The service is under maintenance. Try again later.',
    );
    refusal.retryAfter = RETRY_SECONDS;
    throw refusal;
  };
}
