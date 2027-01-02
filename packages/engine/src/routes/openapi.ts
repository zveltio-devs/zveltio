import { isProduction, modeOn } from '../lib/operational-modes.js';
import { Hono } from 'hono';
import { guardAdmin } from '../lib/admin-guard.js';
import { ENGINE_VERSION } from '../version.js';
import { auth } from '../lib/auth.js';
import { isTenantAdmin } from '../lib/tenancy/index.js';
import answers from './api-answers.json';
import { API_GROUPS } from './api-groups.js';

export { API_GROUPS };

export function openApiRoutes(): Hono {
  const app = new Hono();

  app.get('/', async (c) => {
    // OpenAPI spec leaks the admin/permissions/auth API surface and is
    // useful reconnaissance for a probing attacker. In production we
    // gate it behind admin auth; in dev/staging it stays open so SDK
    // generators (openapi-typescript) work
    // without needing a session.
    //
    // The override OPENAPI_PUBLIC=true keeps the spec public even in
    // production for operators who run a public API docs site.
    const inProd = isProduction();
    const publicOverride = modeOn('OPENAPI_PUBLIC');
    if (inProd && !publicOverride) {
      const user = await guardAdmin(c, auth, isTenantAdmin);
      if (user instanceof Response) return user;
    }
    const spec = buildSpec();
    return c.json(spec);
  });

  return app;
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * A recorded schema with the words and closed value lists the hand-written one has for
 * the same places. A value no test saw as anything but null has an unknown type, not that one.
 */
function withWords(seen: Json, words: unknown): Json {
  const written = isObject(words) ? words : {};
  const { type, ...untyped } = seen;
  const out: Json = type === 'null' ? untyped : { ...seen };
  for (const k of ['description', 'enum', 'example'])
    if (written[k] !== undefined) out[k] = written[k];
  if (isObject(seen.properties)) {
    const within = isObject(written.properties) ? written.properties : {};
    out.properties = Object.fromEntries(
      Object.entries(seen.properties).map(([k, v]) => [k, withWords(v as Json, within[k])]),
    );
  }
  if (isObject(seen.items)) out.items = withWords(seen.items, written.items);
  return out;
}

/**
 * Every contract operation with the answer it gives (`api-answers.json`, ADR 0097), over
 * what is written by hand below. One not written by hand yet has its address and
 * its answers.
 */
function addAnswers(paths: Record<string, Json>): void {
  const plain = (path: string) => path.replace(/\{[^}]+\}/g, '{}');
  const written = new Map(Object.keys(paths).map((p) => [plain(p), p]));
  for (const [op, byStatus] of Object.entries(answers as Record<string, Record<string, Json>>)) {
    const [method = '', address = ''] = op.split(' ');
    const named = address
      .slice('/api'.length)
      .replace(/:(\w+)(\{(?:[^{}]|\{[^{}]*\})*\})?/g, '{$1}')
      .replace(/\/$/, '');
    const path = written.get(plain(named)) ?? named;
    written.set(plain(path), path);
    paths[path] ??= {};
    const item = paths[path];
    const tag = path.split('/')[1] ?? '';
    item[method.toLowerCase()] ??= {
      tags: [tag.charAt(0).toUpperCase() + tag.slice(1)],
      parameters: [...path.matchAll(/\{(\w+)\}/g)].map(([, name]) => ({
        name,
        in: 'path',
        required: true,
        schema: { type: 'string' },
      })),
      responses: { default: { $ref: '#/components/responses/Problem' } },
    };
    const operation = item[method.toLowerCase()] as { responses?: Record<string, Json> };
    operation.responses ??= {};
    const { responses } = operation;
    for (const [status, seen] of Object.entries(byStatus)) {
      const before = responses[status] ?? {};
      const schema = (before.content as Record<string, Json> | undefined)?.['application/json']
        ?.schema;
      responses[status] = {
        description: 'Success',
        ...before,
        content: { 'application/json': { schema: withWords(seen, schema) } },
      };
    }
  }
}

export function buildSpec() {
  const spec = specBody();
  addAnswers(spec.paths);
  for (const [path, item] of Object.entries(spec.paths)) {
    if (API_GROUPS[path.split('/')[1] ?? ''] === 'none') {
      (item as Record<string, unknown>)['x-contract'] = 'none';
    }
  }
  return spec;
}

function specBody() {
  return {
    openapi: '3.1.0',
    info: {
      title: 'Zveltio Engine API',
      version: ENGINE_VERSION,
      // The HTTP API version: the engine's major (ADR 0055 d1).
      'x-api-version': 1,
      description: 'Headless BaaS that becomes a self-hosted SaaS through extensions.',
      contact: { url: 'https://zveltio.com' },
    },
    servers: [{ url: '/api', description: 'Engine API' }],
    security: [{ cookieAuth: [] }, { bearerAuth: [] }, { apiKey: [] }],
    paths: {
      // ── Health ─────────────────────────────────────────────────────────────
      '/health': {
        get: {
          tags: ['Health'],
          summary: 'Health check',
          security: [],
          responses: {
            '200': {
              description: 'Engine is healthy',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      status: { type: 'string', enum: ['ok', 'degraded'] },
                      timestamp: { type: 'string' },
                    },
                  },
                },
              },
            },
            '503': { description: 'Engine is degraded' },
          },
        },
      },
      '/health/version': {
        get: {
          tags: ['Health'],
          summary: 'Engine version and schema info (auth required)',
          responses: {
            '200': { description: 'Version info' },
            '401': {
              description: 'Unauthorized',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
            },
          },
        },
      },
      '/health/ready': {
        get: {
          tags: ['Health'],
          summary: 'Readiness probe — critical dependencies only (public)',
          description:
            'Returns 200 only when every hard dependency (database, migrations) is up. Use as the Kubernetes/load-balancer readinessProbe.',
          security: [],
          responses: {
            '200': { description: 'Ready to serve traffic' },
            '503': { description: 'A critical dependency is down' },
          },
        },
      },
      '/health/deep': {
        get: {
          tags: ['Health'],
          summary: 'Deep health — every subsystem (auth required)',
          description:
            'Runs a check for each subsystem (database, migrations, cache, queue, realtime, storage, extensions) plus any extension-registered checks. Returns 200 only when ALL are healthy; 503 otherwise. `criticalOk` distinguishes a degraded optional dependency from a critical outage.',
          responses: {
            '200': { description: 'All subsystems healthy' },
            '503': { description: 'One or more subsystems unhealthy (see `checks`)' },
            '401': {
              description: 'Unauthorized',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
            },
          },
        },
      },
      '/health/{subsystem}': {
        get: {
          tags: ['Health'],
          summary: 'Probe a single subsystem (instance admin required)',
          description:
            'One of: database, migrations, cache, queue, realtime, storage, extensions, or any extension check (`ext:<name>:<check>`). 200 if healthy, 503 if not, 404 if unknown. Same gate as `/health/deep` — this is its per-subsystem breakdown.',
          parameters: [
            { name: 'subsystem', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Subsystem healthy' },
            '503': { description: 'Subsystem unhealthy' },
            '404': {
              description: 'Unknown subsystem',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
            },
            '401': {
              description: 'Unauthorized',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
            },
            '403': {
              description: 'Forbidden — instance admin required',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
            },
          },
        },
      },

      // ── Auth ───────────────────────────────────────────────────────────────
      '/auth/sign-up/email': {
        post: {
          tags: ['Auth'],
          summary: 'Register new user',
          security: [],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['email', 'password', 'name'],
                  properties: {
                    email: { type: 'string', format: 'email' },
                    password: { type: 'string', minLength: 8 },
                    name: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'User created',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: { user: { type: 'object' }, token: { type: 'string' } },
                  },
                },
              },
            },
          },
        },
      },
      '/auth/sign-in/email': {
        post: {
          tags: ['Auth'],
          summary: 'Sign in with email and password',
          security: [],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['email', 'password'],
                  properties: {
                    email: { type: 'string', format: 'email' },
                    password: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: {
            '200': { description: 'Signed in — session cookie set in response' },
            '401': { description: 'Invalid credentials' },
          },
        },
      },
      '/auth/get-session': {
        get: {
          tags: ['Auth'],
          summary: 'Get current session',
          responses: {
            '200': { description: 'Session + user object' },
            '401': { description: 'Not authenticated' },
          },
        },
      },
      '/auth/sign-out': {
        post: {
          tags: ['Auth'],
          summary: 'Sign out (invalidates session cookie)',
          responses: { '200': { description: 'Signed out' } },
        },
      },

      // ── Collections ────────────────────────────────────────────────────────
      '/collections': {
        get: {
          tags: ['Collections'],
          summary: 'List all collections (admin)',
          responses: {
            '200': {
              description: 'Collections list',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: { collections: { type: 'array', items: { type: 'object' } } },
                  },
                },
              },
            },
            '401': { $ref: '#/components/responses/Unauthorized' },
          },
        },
        post: {
          tags: ['Collections'],
          summary: 'Create a collection (admin) — async DDL',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['name', 'fields'],
                  properties: {
                    name: { type: 'string', pattern: '^[a-z][a-z0-9_]*$' },
                    fields: {
                      type: 'array',
                      minItems: 1,
                      items: {
                        type: 'object',
                        required: ['name', 'type'],
                        properties: {
                          name: { type: 'string' },
                          type: { type: 'string' },
                          required: { type: 'boolean' },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          responses: {
            '202': {
              description: 'DDL job queued',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      success: { type: 'boolean' },
                      message: { type: 'string' },
                      name: { type: 'string' },
                      job_id: {
                        type: 'string',
                        description: 'Follow it at `GET /collections/jobs/{job_id}`',
                      },
                      collection: { type: 'object' },
                    },
                  },
                },
              },
            },
            '400': { description: 'Invalid input' },
          },
        },
      },
      '/collections/{name}': {
        get: {
          tags: ['Collections'],
          summary: 'Get collection schema',
          parameters: [{ name: 'name', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Collection schema' },
            '404': { description: 'Not found' },
          },
        },
        delete: {
          tags: ['Collections'],
          summary: 'Delete a collection and all its data (admin)',
          parameters: [
            { name: 'name', in: 'path', required: true, schema: { type: 'string' } },
            {
              name: 'force',
              in: 'query',
              schema: { type: 'boolean', default: false },
              description: 'Also drop the foreign keys that reference it',
            },
          ],
          responses: {
            '200': { description: 'Deleted' },
            '400': { description: 'Other tables reference it, named in `detail`' },
            '404': { description: 'Not found' },
          },
        },
      },

      // ── Data CRUD ──────────────────────────────────────────────────────────
      '/data': {
        post: {
          tags: ['Data'],
          summary: 'Write several collections in one transaction',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['operations'],
                  properties: {
                    operations: {
                      type: 'array',
                      minItems: 1,
                      maxItems: 100,
                      items: {
                        type: 'object',
                        required: ['op', 'collection'],
                        properties: {
                          op: { type: 'string', enum: ['create', 'update', 'upsert', 'delete'] },
                          collection: { type: 'string' },
                          id: {
                            description:
                              'Of the record to update or delete, or {"$ref": "<as>"} of an earlier operation',
                          },
                          on: {
                            type: 'array',
                            items: { type: 'string' },
                            description: 'Of an upsert: the fields of a unique key',
                          },
                          data: { type: 'object', additionalProperties: true },
                          as: {
                            type: 'string',
                            description: 'Names the record for later operations',
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'One result per operation, in order',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      results: {
                        type: 'array',
                        items: {
                          type: 'object',
                          properties: {
                            status: { type: 'integer' },
                            record: { type: 'object', additionalProperties: true },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
            '400': { description: 'Not a valid list of operations; nothing was written' },
            '409': { description: 'write_conflict: nothing was written, send it again' },
            default: {
              description: 'The refusal of the first refused operation, under /operations/<i>',
            },
          },
        },
      },
      '/data/{collection}': {
        get: {
          tags: ['Data'],
          summary: 'List records',
          parameters: [
            { name: 'collection', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'page', in: 'query', schema: { type: 'integer', default: 1 } },
            { name: 'limit', in: 'query', schema: { type: 'integer', default: 20, maximum: 500 } },
            {
              name: 'sort',
              in: 'query',
              schema: { type: 'string' },
              description: 'Field name to sort by',
            },
            {
              name: 'order',
              in: 'query',
              schema: { type: 'string', enum: ['asc', 'desc'], default: 'desc' },
            },
            {
              name: 'search',
              in: 'query',
              schema: { type: 'string' },
              description: 'Full-text search',
            },
            {
              name: 'filter',
              in: 'query',
              schema: { type: 'string' },
              description:
                'JSON filter: {"field":{"op":value}} — ops: eq, neq, gt, gte, lt, lte, like, in, not_in, null, not_null',
            },
            {
              name: 'field[op]',
              in: 'query',
              schema: { type: 'string' },
              description:
                'Bracket filter (alternative to JSON): ?price[gt]=50&title[like]=pro. On a vector field, near=<record id> orders by cosine distance, answered as _distance',
            },
            {
              name: 'cursor',
              in: 'query',
              schema: { type: 'string' },
              description: 'Keyset pagination: the opaque next_cursor of the previous page',
            },
            {
              name: 'expand',
              in: 'query',
              schema: { type: 'string' },
              description:
                'Comma-separated relation fields, or collections that point here; rel.next goes one level further. Each adds <name>_expanded',
            },
            {
              name: 'fields',
              in: 'query',
              schema: { type: 'string' },
              description:
                'Comma-separated fields to answer (id always is); rel.field narrows a relation named in expand',
            },
            {
              name: 'as_of',
              in: 'query',
              schema: { type: 'string', format: 'date-time' },
              description: 'Time-travel: reconstruct state at this timestamp',
            },
          ],
          responses: {
            '200': {
              description: 'Records list',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      records: { type: 'array', items: { $ref: '#/components/schemas/Record' } },
                      pagination: { $ref: '#/components/schemas/Pagination' },
                      next_cursor: { type: 'string', nullable: true },
                    },
                  },
                },
              },
            },
            '401': { description: 'Unauthorized' },
            '403': { description: 'Forbidden — no read policy for this collection' },
          },
        },
        post: {
          tags: ['Data'],
          summary: 'Create a record, or update the one with the same unique key',
          parameters: [
            { name: 'collection', in: 'path', required: true, schema: { type: 'string' } },
            {
              name: 'on',
              in: 'query',
              schema: { type: 'string' },
              description:
                'The fields of a unique key, comma-separated: updates the record that has the values sent, if there is one',
            },
            {
              name: 'id',
              in: 'query',
              schema: { type: 'string', format: 'uuid' },
              description:
                'The id of the new record, chosen by the client: sent again after a lost answer, it makes no second record',
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': { schema: { type: 'object', additionalProperties: true } },
            },
          },
          responses: {
            '200': {
              description: 'With `on`: the updated record',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/Record' } } },
            },
            '201': {
              description: 'Created record',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/Record' } } },
            },
            '400': { description: 'Validation error' },
            '403': { description: 'Forbidden — no create policy' },
          },
        },
      },
      '/data/{collection}/{id}': {
        get: {
          tags: ['Data'],
          summary: 'Get a single record',
          parameters: [
            { name: 'collection', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
            {
              name: 'expand',
              in: 'query',
              schema: { type: 'string' },
              description:
                'Comma-separated relation fields, or collections that point here; rel.next goes one level further. Each adds <name>_expanded',
            },
            {
              name: 'fields',
              in: 'query',
              schema: { type: 'string' },
              description:
                'Comma-separated fields to answer (id always is); rel.field narrows a relation named in expand',
            },
          ],
          responses: {
            '200': {
              description: 'Record',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/Record' } } },
            },
            '404': { description: 'Not found' },
          },
        },
        patch: {
          tags: ['Data'],
          summary: 'Update a record (partial)',
          parameters: [
            { name: 'collection', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': { schema: { type: 'object', additionalProperties: true } },
            },
          },
          responses: {
            '200': { description: 'Updated record' },
            '403': { description: 'Forbidden — no update policy' },
            '404': { description: 'Not found' },
          },
        },
        delete: {
          tags: ['Data'],
          summary: 'Delete a record',
          parameters: [
            { name: 'collection', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          responses: {
            '200': { description: 'Deleted' },
            '403': { description: 'Forbidden — no delete policy' },
            '404': { description: 'Not found' },
          },
        },
      },

      // ── Permissions ────────────────────────────────────────────────────────
      '/permissions/policies': {
        post: {
          tags: ['Permissions'],
          summary: 'Add a Casbin policy (admin)',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['subject', 'resource', 'action'],
                  properties: {
                    subject: { type: 'string', description: 'User ID or role name' },
                    resource: {
                      type: 'string',
                      description:
                        'Collection name (e.g. "products") or system resource (e.g. "admin")',
                    },
                    action: { type: 'string', description: 'read | create | update | delete | *' },
                  },
                },
              },
            },
          },
          responses: {
            '200': { description: 'Policy added' },
            '401': { description: 'Unauthorized' },
          },
        },
        delete: {
          tags: ['Permissions'],
          summary: 'Remove a Casbin policy (admin)',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['subject', 'resource', 'action'],
                  properties: {
                    subject: { type: 'string' },
                    resource: { type: 'string' },
                    action: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: { '200': { description: 'Policy removed' } },
        },
      },
      '/permissions/roles': {
        post: {
          tags: ['Permissions'],
          summary: 'Assign a Casbin role to a user (admin)',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['userId', 'role'],
                  properties: { userId: { type: 'string' }, role: { type: 'string' } },
                },
              },
            },
          },
          responses: { '200': { description: 'Role assigned' } },
        },
        delete: {
          tags: ['Permissions'],
          summary: 'Remove a Casbin role from a user (admin)',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['userId', 'role'],
                  properties: { userId: { type: 'string' }, role: { type: 'string' } },
                },
              },
            },
          },
          responses: { '200': { description: 'Role removed' } },
        },
      },
      '/permissions/bootstrap': {
        post: {
          tags: ['Permissions'],
          summary: 'Emergency: promote user to god role',
          description:
            'Requires `Authorization: Bearer <RECOVERY_TOKEN>` header. Only available when RECOVERY_TOKEN env var is set (min 32 chars).',
          security: [],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['email'],
                  properties: { email: { type: 'string', format: 'email' } },
                },
              },
            },
          },
          responses: {
            '200': { description: 'User promoted to god role' },
            '401': { description: 'Invalid token' },
            '403': { description: 'Recovery mode not enabled' },
            '404': { description: 'User not found' },
          },
        },
      },

      // ── Users ──────────────────────────────────────────────────────────────
      '/users': {
        get: {
          tags: ['Users'],
          summary: 'List users (admin)',
          parameters: [
            { name: 'page', in: 'query', schema: { type: 'integer', default: 1 } },
            { name: 'limit', in: 'query', schema: { type: 'integer', default: 20, maximum: 200 } },
            { name: 'search', in: 'query', schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Users list' },
            '401': { description: 'Unauthorized' },
          },
        },
      },

      // ── Extension actions ──────────────────────────────────────────────────
      '/actions': {
        get: {
          tags: ['Extensions'],
          summary:
            'The extension actions the caller (session or API key) may run, with their input JSON Schema',
          responses: {
            '200': {
              description: 'Runnable actions',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      actions: {
                        type: 'array',
                        items: {
                          type: 'object',
                          properties: {
                            extension: { type: 'string' },
                            name: { type: 'string' },
                            input: { type: 'object' },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
            '401': { description: 'Unauthorized' },
          },
        },
      },

      // ── Webhooks ───────────────────────────────────────────────────────────
      '/webhooks': {
        get: {
          tags: ['Webhooks'],
          summary: 'List webhooks (admin)',
          responses: { '200': { description: 'Webhooks list' } },
        },
        post: {
          tags: ['Webhooks'],
          summary: 'Create a webhook — signing secret auto-generated if omitted',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['name', 'url', 'events'],
                  properties: {
                    name: { type: 'string' },
                    url: { type: 'string', format: 'uri' },
                    events: {
                      type: 'array',
                      items: { type: 'string', enum: ['insert', 'update', 'delete', '*'] },
                    },
                    collections: { type: 'array', items: { type: 'string' } },
                    secret: {
                      type: 'string',
                      description:
                        'HMAC-SHA256 signing secret. Omit to auto-generate a 32-byte secret. Plaintext returned only once.',
                    },
                    method: {
                      type: 'string',
                      enum: ['POST', 'PUT', 'PATCH'],
                      default: 'POST',
                    },
                    retry_attempts: { type: 'integer', minimum: 0, maximum: 10, default: 3 },
                    timeout: {
                      type: 'integer',
                      minimum: 1000,
                      maximum: 30_000,
                      default: 5000,
                      description: 'Request timeout in ms',
                    },
                    headers: { type: 'object', additionalProperties: { type: 'string' } },
                    active: { type: 'boolean', default: true },
                    run_as_role: {
                      type: 'string',
                      description: 'The role its payloads are read as (ADR 0004); default `member`',
                    },
                  },
                },
              },
            },
          },
          responses: {
            '201': {
              description: 'Webhook created — `secret` is the plaintext value, shown once only',
            },
          },
        },
      },
      '/webhooks/{id}': {
        get: {
          tags: ['Webhooks'],
          summary: 'Get a webhook (secret masked as ••••••••)',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          responses: {
            '200': { description: 'Webhook object' },
            '404': { description: 'Not found' },
          },
        },
        patch: {
          tags: ['Webhooks'],
          summary: 'Update a webhook',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    name: { type: 'string' },
                    url: { type: 'string', format: 'uri' },
                    events: {
                      type: 'array',
                      items: { type: 'string', enum: ['insert', 'update', 'delete', '*'] },
                    },
                    collections: { type: 'array', items: { type: 'string' } },
                    secret: { type: 'string' },
                    method: { type: 'string', enum: ['POST', 'PUT', 'PATCH'] },
                    active: { type: 'boolean' },
                    retry_attempts: { type: 'integer', minimum: 0, maximum: 10 },
                    timeout: { type: 'integer', minimum: 1000, maximum: 30_000 },
                    headers: { type: 'object', additionalProperties: { type: 'string' } },
                    run_as_role: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: { '200': { description: 'Updated' }, '404': { description: 'Not found' } },
        },
        delete: {
          tags: ['Webhooks'],
          summary: 'Delete a webhook',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          responses: { '200': { description: 'Deleted' }, '404': { description: 'Not found' } },
        },
      },
      '/webhooks/{id}/rotate-secret': {
        post: {
          tags: ['Webhooks'],
          summary: 'Rotate signing secret — new plaintext returned once',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          responses: {
            '200': {
              description: 'New secret',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: { secret: { type: 'string' }, webhook: { type: 'object' } },
                  },
                },
              },
            },
          },
        },
      },
      '/webhooks/{id}/test': {
        post: {
          tags: ['Webhooks'],
          summary: 'Send a synthetic test event to verify the endpoint is reachable',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          responses: { '200': { description: 'Test payload sent' } },
        },
      },
      '/webhooks/{id}/deliveries': {
        get: {
          tags: ['Webhooks'],
          summary: 'List delivery history',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
            { name: 'limit', in: 'query', schema: { type: 'integer', default: 50, maximum: 500 } },
          ],
          responses: { '200': { description: 'Deliveries list' } },
        },
      },
      '/webhooks/dlq': {
        get: {
          tags: ['Webhooks'],
          summary: 'List the deliveries that failed every try',
          responses: { '200': { description: '`{ entries, available }`' } },
        },
      },
      '/webhooks/dlq/replay': {
        post: {
          tags: ['Webhooks'],
          summary: 'Queue failed deliveries again',
          responses: { '200': { description: '`{ replayed }`: how many were queued' } },
        },
      },

      // ── API Keys ───────────────────────────────────────────────────────────
      '/me/api-keys': {
        get: {
          tags: ['API Keys'],
          summary: "The signed-in member's own keys (session only; ADR 0010)",
          responses: { '200': { description: 'API keys list, never hashes or raw keys' } },
        },
        post: {
          tags: ['API Keys'],
          summary:
            'Issue an own key: needs the member_api_keys switch, a step-up, explicit scopes and an expiry at most one year out; at most 10 active',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['name', 'scopes', 'expires_at'],
                  properties: {
                    name: { type: 'string' },
                    scopes: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          collection: { type: 'string' },
                          actions: { type: 'array', items: { type: 'string' } },
                        },
                      },
                    },
                    expires_at: { type: 'string', format: 'date-time' },
                    rls_bypass: { type: 'boolean' },
                  },
                },
              },
            },
          },
          responses: {
            '200': { description: 'Key created; `key` holds the raw key, shown once' },
            '403': {
              description: 'Switch off, step-up required, or rls_bypass without data:view_all',
            },
            '409': { description: 'api_key_limit: 10 active keys already' },
          },
        },
      },
      '/me/api-keys/{id}': {
        delete: {
          tags: ['API Keys'],
          summary: 'Revoke one of your own keys',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          responses: { '200': { description: 'Key revoked' }, '404': { description: 'Not found' } },
        },
      },
      '/api-keys': {
        get: {
          tags: ['API Keys'],
          summary: "The request tenant's API keys (instance or tenant administrator; ADR 0046)",
          responses: { '200': { description: 'API keys list' } },
        },
        post: {
          tags: ['API Keys'],
          summary: 'Create an API key — raw zvk_ key returned once',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['name'],
                  properties: {
                    name: { type: 'string' },
                    scopes: {
                      type: 'array',
                      items: {
                        type: 'object',
                        required: ['collection', 'actions'],
                        properties: {
                          collection: { type: 'string' },
                          actions: { type: 'array', items: { type: 'string' } },
                        },
                      },
                    },
                    rate_limit: { type: ['integer', 'null'], minimum: 1, maximum: 1_000_000 },
                    expires_at: { type: 'string', format: 'date-time' },
                    rls_bypass: { type: 'boolean', default: false },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description:
                'API key created — `key` field contains the `zvk_...` plaintext, shown once only',
            },
          },
        },
      },
      '/api-keys/{id}': {
        delete: {
          tags: ['API Keys'],
          summary: 'Revoke an API key immediately',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          responses: { '200': { description: 'Key revoked' }, '404': { description: 'Not found' } },
        },
      },
      '/api-keys/{id}/rate-limit': {
        put: {
          tags: ['API Keys'],
          summary: 'Set a per-key rate limit override (takes precedence over tier defaults)',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['window_ms', 'max_requests'],
                  properties: {
                    window_ms: {
                      type: 'integer',
                      example: 60000,
                      description: 'Window size in ms',
                    },
                    max_requests: {
                      type: 'integer',
                      example: 1000,
                      description: 'Max requests allowed in the window',
                    },
                  },
                },
              },
            },
          },
          responses: { '200': { description: 'Rate limit applied' } },
        },
        delete: {
          tags: ['API Keys'],
          summary: 'Remove per-key rate limit override (reverts to tier default)',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          responses: { '200': { description: 'Override removed' } },
        },
      },

      // ── Realtime ───────────────────────────────────────────────────────────
      '/realtime/stream': {
        get: {
          tags: ['Realtime'],
          summary: 'SSE stream — data changes, presence events, broadcast messages',
          parameters: [
            {
              name: 'collection',
              in: 'query',
              schema: { type: 'string' },
              description: 'Comma-separated collection names to watch',
            },
            {
              name: 'channel',
              in: 'query',
              schema: { type: 'string' },
              description:
                'Extra channels: record:<collection>:<id> (who has the record open), broadcast:name',
            },
          ],
          responses: {
            '200': {
              description:
                'text/event-stream — events: `connected` once, `data` for every change, `presence`, `unsubscribed`, a broadcast under its own name, `ping`',
              content: { 'text/event-stream': { schema: { type: 'string' } } },
            },
          },
        },
      },
      '/realtime/broadcast/{channel}': {
        post: {
          tags: ['Realtime'],
          summary: 'Broadcast a message to all SSE subscribers on a channel (tenant admin)',
          parameters: [{ name: 'channel', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['event', 'payload'],
                  properties: { event: { type: 'string' }, payload: { type: 'object' } },
                },
              },
            },
          },
          responses: { '200': { description: 'Message delivered to all active subscribers' } },
        },
      },

      // ── Admin ──────────────────────────────────────────────────────────────
      '/admin/rate-limits': {
        get: {
          tags: ['Admin'],
          summary: 'List all rate limit configs — tiers, API-key and tenant limits',
          responses: {
            '200': {
              description:
                '`rate_limits`: every row (tiers, `apikey:<id>`, `tenant:<tier>`, ' +
                '`tenant:<tier>:<tenantId>`). `tiers`: the tier names a tenant key may use.',
            },
          },
        },
      },
      '/admin/rate-limits/{keyPrefix}': {
        patch: {
          tags: ['Admin'],
          summary: 'Update a rate limit at runtime — no restart needed',
          description:
            'A tier (`api`, `write`, …) or an existing row is updated. A per-tenant limit is ' +
            'created on first PATCH (window_ms and max_requests required): `tenant:<tier>` is ' +
            'the default for every tenant on that tier, `tenant:<tier>:<tenantId>` overrides ' +
            'it for one tenant. No active tenant row means no tenant limit. Instance admins only.',
          parameters: [
            {
              name: 'keyPrefix',
              in: 'path',
              required: true,
              schema: { type: 'string', example: 'tenant:api' },
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    window_ms: { type: 'integer', minimum: 1000, maximum: 3_600_000 },
                    max_requests: { type: 'integer', minimum: 1, maximum: 100_000 },
                    is_active: { type: 'boolean' },
                    description: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: {
            '200': { description: 'Updated — takes effect within 60 seconds (config cache TTL)' },
            '400': {
              description: 'Malformed tenant key, or a new tenant limit without both numbers',
            },
            '404': { description: 'No such tier or row' },
          },
        },
      },
      '/admin/rate-limits/reset': {
        post: {
          tags: ['Admin'],
          summary: 'Reset all rate limit tiers to built-in defaults',
          responses: { '200': { description: 'Reset to defaults' } },
        },
      },
      '/admin/field-permits': {
        get: {
          tags: ['Admin'],
          summary: 'List what is permitted per field',
          parameters: [
            {
              name: 'collection',
              in: 'query',
              schema: { type: 'string' },
              description: 'Filter by collection name',
            },
          ],
          responses: { '200': { description: 'Field permits' } },
        },
        post: {
          tags: ['Admin'],
          summary: 'Permit something on one field',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['collection_name', 'field_name', 'permit'],
                  properties: {
                    collection_name: { type: 'string' },
                    field_name: { type: 'string' },
                    permit: {
                      type: 'string',
                      enum: ['link_unreadable', 'open_file'],
                      description:
                        '`link_unreadable`: a new link of the field asks only that the record exists, not that its writer may read it. `open_file`: a record opens the file it owns in the field to whoever may read the record',
                    },
                  },
                },
              },
            },
          },
          responses: {
            '201': { description: 'Permitted' },
            '422': { description: 'No such field, or the permit does not apply to it' },
          },
        },
      },
      '/admin/field-permits/{id}': {
        delete: {
          tags: ['Admin'],
          summary: 'Take a field permit back',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          responses: { '200': { description: 'Removed' }, '404': { description: 'Not found' } },
        },
      },
      '/admin/column-permissions': {
        get: {
          tags: ['Admin'],
          summary: 'List column-level permission rules',
          parameters: [
            {
              name: 'collection',
              in: 'query',
              schema: { type: 'string' },
              description: 'Filter by collection name',
            },
          ],
          responses: { '200': { description: 'Column permission rules' } },
        },
        post: {
          tags: ['Admin'],
          summary: 'Create or upsert a column permission rule',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['collection_name', 'column_name', 'role'],
                  properties: {
                    collection_name: { type: 'string' },
                    column_name: {
                      type: 'string',
                      description: 'Column name or `*` for all columns',
                    },
                    role: {
                      type: 'string',
                      description: 'Role name or `*` to match all roles. Admins always bypass.',
                    },
                    can_read: { type: 'boolean', default: true },
                    can_write: { type: 'boolean', default: true },
                  },
                },
              },
            },
          },
          responses: { '201': { description: 'Rule created or updated' } },
        },
      },
      '/admin/column-permissions/{id}': {
        put: {
          tags: ['Admin'],
          summary: 'Update a column permission rule',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: { can_read: { type: 'boolean' }, can_write: { type: 'boolean' } },
                },
              },
            },
          },
          responses: { '200': { description: 'Updated' }, '404': { description: 'Not found' } },
        },
        delete: {
          tags: ['Admin'],
          summary: 'Delete a column permission rule',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          responses: { '200': { description: 'Deleted' }, '404': { description: 'Not found' } },
        },
      },

      // ── Notifications ──────────────────────────────────────────────────────
      '/notifications/push-tokens': {
        post: {
          tags: ['Notifications'],
          summary: 'Register a device push token (FCM/APNS/Web)',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['token', 'platform'],
                  properties: {
                    token: {
                      type: 'string',
                      description: 'FCM registration token or APNS device token',
                    },
                    platform: { type: 'string', enum: ['fcm', 'apns', 'web'] },
                    device_name: { type: 'string', maxLength: 100 },
                  },
                },
              },
            },
          },
          responses: { '200': { description: 'Token registered' } },
        },
        get: {
          tags: ['Notifications'],
          summary: 'List push tokens for the current user',
          responses: { '200': { description: 'Push tokens list' } },
        },
      },
      '/notifications/push-tokens/{id}': {
        delete: {
          tags: ['Notifications'],
          summary: 'Unregister a push token',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          responses: {
            '200': { description: 'Token removed' },
          },
        },
      },

      // ── Settings ───────────────────────────────────────────────────────────
      '/settings': {
        get: {
          tags: ['Settings'],
          summary: 'Get all settings',
          responses: { '200': { description: 'Settings object' } },
        },
      },
      '/settings/{key}': {
        get: {
          tags: ['Settings'],
          summary: 'Get one setting (admin)',
          parameters: [{ name: 'key', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: '`{ key, value }`' },
            '404': { description: 'Not set' },
          },
        },
        put: {
          tags: ['Settings'],
          summary: 'Write one setting (admin)',
          parameters: [{ name: 'key', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: { value: {}, is_public: { type: 'boolean' } },
                },
              },
            },
          },
          responses: {
            '200': { description: 'Written' },
            '400': {
              description: 'Not a setting that can be written, or a value it does not take',
            },
          },
        },
      },
      '/settings/bulk': {
        patch: {
          tags: ['Settings'],
          summary: 'Write several settings, all or none (admin)',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  description: 'Each member is a setting key and its value',
                  additionalProperties: true,
                },
              },
            },
          },
          responses: { '200': { description: '`updated` names the keys written' } },
        },
      },

      // ── Storage ────────────────────────────────────────────────────────────
      '/storage': {
        get: {
          tags: ['Storage'],
          summary: 'List files',
          parameters: [
            {
              name: 'folder_id',
              in: 'query',
              schema: { type: 'string', format: 'uuid' },
              description: 'Without it, the files in no folder',
            },
            { name: 'page', in: 'query', schema: { type: 'integer', default: 1 } },
            { name: 'limit', in: 'query', schema: { type: 'integer', default: 50, maximum: 200 } },
          ],
          responses: { '200': { description: 'Files list' } },
        },
      },
      '/storage/upload': {
        post: {
          tags: ['Storage'],
          summary: 'Upload a file',
          requestBody: {
            required: true,
            content: {
              'multipart/form-data': {
                schema: {
                  type: 'object',
                  required: ['file'],
                  properties: {
                    file: { type: 'string', format: 'binary' },
                    folder_id: { type: 'string', format: 'uuid' },
                    public: {
                      type: 'string',
                      enum: ['true'],
                      description: 'Served at a bare public URL; otherwise by signed URL only',
                    },
                  },
                },
              },
            },
          },
          responses: { '201': { description: 'File uploaded' } },
        },
      },
    },
    components: {
      responses: {
        Problem: {
          description: 'Refused or failed',
          content: {
            'application/problem+json': { schema: { $ref: '#/components/schemas/Error' } },
          },
        },
        Unauthorized: {
          description: 'Not authenticated',
          content: {
            'application/problem+json': { schema: { $ref: '#/components/schemas/Error' } },
          },
        },
        Forbidden: {
          description: 'Insufficient permissions',
          content: {
            'application/problem+json': { schema: { $ref: '#/components/schemas/Error' } },
          },
        },
      },
      schemas: {
        // Unified error envelope (H-13). Every non-2xx response is RFC 9457
        // `application/problem+json` with a STABLE `code` clients can switch on.
        Error: {
          type: 'object',
          description:
            'RFC 9457 problem-details envelope. `code` is a stable machine string. ' +
            'Common codes: `unauthorized`, `forbidden`, `not_found`, `validation_failed`, ' +
            '`conflict`, `rate_limited`, `internal_error`, `tenant.membership_required`, ' +
            '`permission.unavailable` (503: permissions could not be checked; retry after `Retry-After` seconds).',
          properties: {
            type: { type: 'string', description: 'Problem type URI (`about:blank` by default)' },
            title: { type: 'string', description: 'Short human-readable summary' },
            status: { type: 'integer', description: 'HTTP status code' },
            detail: { type: 'string', description: 'Explanation specific to this occurrence' },
            instance: { type: 'string', description: 'The request path' },
            code: { type: 'string', description: 'Stable machine-readable error code' },
            traceId: { type: 'string', description: 'Correlation id for server logs / trace' },
            errors: {
              description:
                'Each failure in the request (ADR 0072): `pointer` is an RFC 6901 JSON Pointer ' +
                'into the request body (`/title`, `/records/3/title`; `""` for the body as a whole), ' +
                '`code` a stable code where one exists. `step_up_required`, `gone` and the ' +
                'realtime `denied` refusal carry an object here instead, documented with the code.',
              oneOf: [
                {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      pointer: { type: 'string' },
                      detail: { type: 'string' },
                      code: { type: 'string' },
                    },
                    required: ['pointer', 'detail'],
                  },
                },
                { type: 'object', additionalProperties: true },
              ],
            },
          },
          required: ['type', 'title', 'status', 'code'],
        },
        Pagination: {
          type: 'object',
          properties: {
            total: { type: 'integer' },
            page: { type: 'integer' },
            limit: { type: 'integer' },
            pages: { type: 'integer' },
          },
        },
        Record: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            created_at: { type: 'string', format: 'date-time' },
            updated_at: { type: 'string', format: 'date-time' },
            status: { type: 'string' },
          },
          additionalProperties: true,
        },
      },
      securitySchemes: {
        cookieAuth: { type: 'apiKey', in: 'cookie', name: 'better-auth.session_token' },
        apiKey: { type: 'apiKey', in: 'header', name: 'X-API-Key' },
        // A native client presents the same session as a signed bearer token.
        bearerAuth: { type: 'http', scheme: 'bearer' },
      },
    },
  };
}
