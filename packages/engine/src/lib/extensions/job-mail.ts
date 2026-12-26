/**
 * A job's `host.mail.send` (ADR 0092): one plain-text message through the
 * engine's own mail server, from its configured sender. Everything it receives
 * is the extension's, checked here; the caller holds the run's budget and the
 * capability.
 */

import { z } from 'zod';
import { isEmailConfigured, sendEmail } from '../email.js';
import { problem } from '../problem.js';
import { fromBase64Strict } from './job-runner.js';

/** Messages one run may send, and how many at once. */
export const MAIL_LIMITS = { messages: 50, inFlight: 2 } as const;
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

// One bare address: a mailer reads a list out of commas and a name out of `<`.
const address = z.email().max(320);
const oneLine = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((s) => !/\p{Cc}/u.test(s), 'must be one line');

const messageSchema = z
  .object({
    to: z.array(address).min(1).max(10),
    subject: oneLine(500),
    text: z.string().min(1).max(100_000),
    replyTo: address.optional(),
    attachments: z
      .array(z.object({ filename: oneLine(200), contentType: oneLine(200).optional() }).strict())
      .max(5)
      .default([]),
  })
  .strict();

/** Send `message`, whose attachments' bytes come beside it as base64, in their order. */
export async function sendJobMail(message: unknown, contents: unknown): Promise<void> {
  const parsed = messageSchema.safeParse(message);
  if (!parsed.success) {
    throw problem(
      'invalid_input',
      400,
      `host.mail.send: ${parsed.error.issues
        .map((i) => `${i.path.join('.')}: ${i.message}`)
        .join('; ')}`,
    );
  }
  const { to, subject, text, replyTo, attachments } = parsed.data;
  if (!Array.isArray(contents) || contents.length !== attachments.length) {
    throw problem('invalid_input', 400, 'host.mail.send: each attachment needs its content');
  }
  const files = attachments.map((a, i) => ({
    ...a,
    content: fromBase64Strict(String(contents[i]), 'host.mail.send: content'),
  }));
  if (files.reduce((n, f) => n + f.content.length, 0) > MAX_ATTACHMENT_BYTES) {
    throw problem(
      'payload_too_large',
      413,
      `host.mail.send: at most ${MAX_ATTACHMENT_BYTES} bytes of attachments`,
    );
  }
  if (!isEmailConfigured()) {
    throw problem(
      'mail_not_configured',
      409,
      'No mail server is set: an administrator sets it in Settings, or SMTP_HOST in the environment.',
    );
  }
  try {
    await sendEmail({ to: to.join(', '), subject, text, replyTo, attachments: files });
  } catch (err) {
    throw problem('mail_failed', 502, err instanceof Error ? err.message : String(err));
  }
}
