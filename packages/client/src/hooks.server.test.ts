// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { safeHtml } from '#lib/ext/content/pages/sanitize.js';
import { handleFetch } from './hooks.server';

const refusal = () =>
  Response.json({ code: 'second_factor_required', detail: 'second factor' }, { status: 403 });

async function load(init?: RequestInit) {
  // The engine refuses the unproven session and serves the visitor.
  const engineFetch = vi.fn(async (req: Request) =>
    req.headers.has('cookie') ? refusal() : new Response('public page'),
  );
  const request = new Request('https://app.test/api/pages/home', {
    headers: { cookie: 's=1', 'accept-language': 'ro' },
    ...init,
  });
  const event = { platform: { engineFetch }, url: new URL('https://app.test/') };
  const res = await handleFetch({ event, request, fetch: vi.fn() } as never);
  return { res, engineFetch };
}

it('renders a public page as for a visitor when the session owes its second factor', async () => {
  const { res, engineFetch } = await load();
  expect(await res.text()).toBe('public page');
  expect(engineFetch.mock.calls[1]?.[0].headers.get('accept-language')).toBe('ro');
});

it('never sends a write again without the session', async () => {
  const { res, engineFetch } = await load({ method: 'POST' });
  expect(res.status).toBe(403);
  expect(engineFetch).toHaveBeenCalledTimes(1);
});

it('keeps the headings and links of authored text in what the server draws', () => {
  expect(safeHtml('<h2>Chairs</h2><a href="/shop">shop</a><script>x()</script>')).toBe(
    '<h2>Chairs</h2><a href="/shop">shop</a>',
  );
});
