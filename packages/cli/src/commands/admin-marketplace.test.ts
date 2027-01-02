import { expect, it } from 'bun:test';
import { join } from 'node:path';

const ID = '11111111-1111-4111-8111-111111111111';

async function run(registry: string, ...args: string[]) {
  const p = Bun.spawn(
    ['bun', join(import.meta.dir, '..', 'index.ts'), 'admin', 'marketplace', ...args],
    { env: { ...process.env, ZVELTIO_REGISTRY_URL: registry, ZVELTIO_ADMIN_COOKIE: 's=1' } },
  );
  const out = await new Response(p.stdout).text();
  return { code: await p.exited, out };
}

it('shows what a version newly asks for, and certifies only when told to', async () => {
  const sent: unknown[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const { pathname } = new URL(req.url);
      if (req.method === 'POST') {
        sent.push([pathname, ((await req.json()) as { certify?: boolean }).certify]);
        return Response.json({ ok: true });
      }
      return Response.json({
        count: 1,
        pending: [
          {
            id: ID,
            name: 'acme/x',
            version: '1.1.0',
            publisher_email: 'a@b.c',
            published_version: '1.0.0',
            checks: {
              capabilities: { added: ['mail:send'], removed: [] },
              needsReview: ['asks for mail:send'],
              build: {
                reproducible: true,
                valid: true,
                tests: false,
                dependencies: true,
                notes: ['1 fail'],
              },
            },
          },
        ],
      });
    },
  });
  const url = server.url.origin;
  try {
    const list = await run(url, 'pending');
    expect(list.out).toContain('+ mail:send');
    expect(list.out).toContain('failed (tests) 1 fail');
    await run(url, 'approve', 'acme/x');
    await run(url, 'approve', 'acme/x', '--certify');
    expect((await run(url, 'certify', ID)).code).toBe(0);
    expect(sent).toEqual([
      [`/api/admin/approve/${ID}`, undefined],
      [`/api/admin/approve/${ID}`, true],
      [`/api/admin/certify/${ID}`, undefined],
    ]);
  } finally {
    await server.stop(true);
  }
});
