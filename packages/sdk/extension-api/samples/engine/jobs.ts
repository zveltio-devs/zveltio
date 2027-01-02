// What an author writes in `engine/jobs.ts`, type-checked against the live types
// by `bun run check:extension-api`. Nothing here runs.
import type { ExtensionJob, JobHost, JobMailMessage } from '../../../src/extension/index.js';

const sendReceipt: ExtensionJob = async (input, host: JobHost) => {
  const { id } = input as { id: string };
  const repair = await host.collections.read('repairs', id);
  const pdf = await host.pdf.render(`<h1>${repair?.title}</h1>`, { pageSize: '80mm' });
  const message: JobMailMessage = {
    to: ['customer@example.com'],
    subject: 'Your receipt',
    text: 'Attached.',
    replyTo: 'shop@example.com',
    attachments: [{ filename: 'receipt.pdf', contentType: 'application/pdf', content: pdf }],
  };
  await host.mail.send(message);
};

const storeReceipt: ExtensionJob = async (input, host) => {
  const kept = await host.files?.get((input as { id: string }).id);
  if (kept) await host.files?.put(kept.bytes);
  await host.files?.expire({ folder: 'receipts', olderThanDays: 90 });
  await host.enqueue('sendReceipt', input);
};

const track: ExtensionJob = async (_input, host) => {
  const answer = await host.fetch?.('https://api.example.com/status', { method: 'POST' });
  const hosts = await host.egress?.slot('mailbox');
  const socket = await host.egress?.connect?.('mailbox', {
    host: hosts?.[0] ?? 'mail.example.com',
    port: 143,
    tls: 'starttls',
  });
  await socket?.startTls();
  await socket?.write('a1 NOOP\r\n');
  const line: Uint8Array | null | undefined = await socket?.read(1024);
  await socket?.close();
  await host.collections.insert('repairs', { title: `${answer?.status} ${line?.length}` });
};

const remind: ExtensionJob = async (_input, host) => {
  await host.collections.list('repairs', { filter: { due_on: { lt: host.timezone } } });
};
const tidy: ExtensionJob = async () => {};

const jobs: Record<string, ExtensionJob> = { sendReceipt, storeReceipt, track, remind, tidy };
export default jobs;
