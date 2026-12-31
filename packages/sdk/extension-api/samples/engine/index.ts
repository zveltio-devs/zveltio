// What an author writes in `engine/index.ts`, type-checked against the live types
// by `bun run check:extension-api`. Nothing here runs.
import type {
  ActionHost,
  DataApiReadQuery,
  DeclaredRouteHost,
  DirectoryAccount,
  ExtensionAction,
  FilterOp,
  RouteHandler,
  UpdateExpect,
  ZveltioExtension,
} from '../../../src/extension/index.js';
import { ActionRefusal, todayIn } from '../../../src/extension/index.js';

interface Repair {
  id: string;
  title: string;
  status: 'open' | 'waiting' | 'done';
  technician: string | null;
  total: string | null;
}

const only: DataApiReadQuery = {
  page: 1,
  limit: 100,
  sort: 'due_on',
  order: 'asc',
  filter: { status: { neq: 'done' }, technician: { null: true } },
  search: 'pump',
  cursor: '',
  count: 'none',
  expand: 'device',
  fields: 'id,title,status',
};
const op: FilterOp = 'starts_with';

const finish: ExtensionAction = async (input, host: ActionHost) => {
  const { id, total } = input as { id: string; total?: number };
  const repair = await host.collections.read<Repair>('repairs', id);
  if (!repair) throw new ActionRefusal(404, 'NOT_FOUND', 'No such repair');
  if (repair.status === 'done') throw new ActionRefusal(409, 'DONE', 'Already finished');
  const { records } = await host.collections.list<{ price: string | null }>('repair_lines', {
    filter: JSON.stringify({ repair: { eq: id } }),
  });
  const expect: UpdateExpect = { status: ['open', 'waiting'] };
  await host.collections.update(
    'repairs',
    id,
    { status: 'done', total: total ?? records.length, due_on: todayIn(host.timezone) },
    { expect },
  );
  await host.actions?.run('operations/inventory', 'consume', { repair: id });
  await host.enqueue('sendReceipt', { id });
  await host.enqueue('storeReceipt', { id }, { files: true });
  return { view: 'services.repair', params: { id } };
};

const attachReport: ExtensionAction = async (input, host) => {
  const { id, file } = input as { id: string; file: string };
  const { bytes, name, contentType, size } = (await host.files?.read(file)) ?? {
    bytes: new Uint8Array(),
    name: '',
    contentType: '',
    size: 0,
  };
  const page = await host.pdf?.render(`<h1>${name} ${contentType} ${size}</h1>`, {
    pageSize: 'A4',
    orientation: 'portrait',
    margin: 10,
  });
  const saved = await host.files?.put(page ?? bytes, { contentType: 'application/pdf' });
  if (saved) await host.files?.share(saved.id);
  await host.collections.update('repairs', id, { report: saved?.id ?? null });
  return { file: saved?.id };
};

const summary: ExtensionAction = async (_input, host) => {
  const { records } = await host.collections.list('repairs', only);
  return { rows: records.map((r) => ({ technician: r.technician, total: r.total })), op };
};

const findAnything: ExtensionAction = async (_input, host) => {
  const found = await host.collections.catalog?.();
  const created = await host.collections.insert('repairs', { title: 'Found' });
  await host.collections.delete('repairs', String(created.id));
  return {
    fields: found?.collections.flatMap((c) =>
      c.fields.map((f) => [c.name, c.display_name, f.name, f.type, f.required, f.label]),
    ),
  };
};

const json = (value: unknown, status = 200) => Response.json(value, { status });
const directory = (host: DeclaredRouteHost) => {
  if (!host.identity) throw new ActionRefusal(403, 'NO_IDENTITY', 'Not allowed');
  return host.identity;
};

const carrierWebhook: RouteHandler = async (request, { host }) => {
  await host.enqueue?.('track', await request.json());
  return new Response(null, { status: 202 });
};
const statusPage: RouteHandler = async (_request, { host }) => {
  const settings = await host.own?.list('repair_settings', { limit: 1 });
  const one = await host.own?.read('repair_settings', 'main');
  return new Response(`${settings?.records.length} ${one?.note}`);
};
const readAccount: RouteHandler = async (_request, { params, host }) => {
  const account: DirectoryAccount | null | undefined = await directory(host).get?.(
    params.id as string,
  );
  const others = await directory(host).list?.({ email: 'a@example.com', limit: 10, offset: 0 });
  return account ? json({ ...account, others: others?.length }) : json(null, 404);
};
const putAccount: RouteHandler = async (request, { params, host }) => {
  const { email, name } = (await request.json()) as { email: string; name?: string };
  const account = await directory(host).provision?.({
    subject: params.id as string,
    email,
    name,
    active: true,
  });
  const file = await host.files?.put('photo.png', new Uint8Array(), { folderId: 'photos' });
  if (file) await host.files?.delete(file.id);
  return json(account);
};
const patchAccount: RouteHandler = async (request, { params, host }) => {
  const patch = (await request.json()) as { email?: string; name?: string; active?: boolean };
  await directory(host).update?.(params.id as string, { email: patch.email, name: patch.name });
  return json(await directory(host).setActive?.(params.id as string, patch.active === true));
};
const removeAccount: RouteHandler = async (_request, { params, host }) => {
  await directory(host).remove?.(params.id as string);
  return new Response(null, { status: 204 });
};

const extension: ZveltioExtension = {
  actions: { finish, attachReport, summary, findAnything },
  routes: { carrierWebhook, statusPage, readAccount, putAccount, patchAccount, removeAccount },
};
export default extension;
