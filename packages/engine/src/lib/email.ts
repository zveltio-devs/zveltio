/**
 * The engine's own outbound email — one SMTP transport, shared by auth mails
 * (magic link, password reset, verification), user invitations, backup
 * failures and the flow `send_email` step.
 *
 * The server is the environment's (`SMTP_*`) when `SMTP_HOST` is set, whole;
 * else the one saved in Settings (`lib/mail-settings.ts`). Never a mix of the
 * two: a password from one would be sent to the host of the other.
 */

export interface SmtpSettings {
  host: string;
  port: number;
  /** Refuse to send in the clear. Port 465 speaks TLS from the first byte, any other upgrades. */
  tls: boolean;
  user: string;
  pass: string;
  from: string;
}

let _settings: SmtpSettings | null = null;

/** The server saved in Settings; null when none is. Only `lib/mail-settings.ts` and tests call it. */
export function setSmtpSettings(next: SmtpSettings | null): void {
  _settings = next;
}

interface Connection {
  host: string;
  port: number;
  secure: boolean;
  requireTLS: boolean;
  auth?: { user: string; pass: string };
}

function connection(): Connection | null {
  const env = process.env;
  if (env.SMTP_HOST) {
    const port = parseInt(env.SMTP_PORT || '587');
    // Unset means "what the port implies": 465 is implicit TLS, and STARTTLS
    // against it hangs until the connection times out.
    const secure = env.SMTP_SECURE?.trim().toLowerCase();
    return {
      host: env.SMTP_HOST,
      port,
      secure: secure ? secure === 'true' || secure === '1' : port === 465,
      requireTLS: false,
      auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASS || '' } : undefined,
    };
  }
  if (!_settings) return null;
  const { host, port, tls, user, pass } = _settings;
  const secure = port === 465;
  return {
    host,
    port,
    secure,
    requireTLS: tls && !secure,
    auth: user ? { user, pass } : undefined,
  };
}

function sender(): string {
  const from = process.env.SMTP_HOST
    ? process.env.SMTP_FROM || process.env.SMTP_USER
    : _settings?.from || _settings?.user;
  return from || 'no-reply@zveltio.com';
}

// One pooled transport for every sender, made again when the server it was
// made for is no longer the configured one.
let _smtpTransport: import('nodemailer').Transporter | null = null;
let _smtpFingerprint = '';

async function getSmtpTransport(to: Connection): Promise<import('nodemailer').Transporter> {
  const fp = JSON.stringify(to);
  if (_smtpTransport && fp === _smtpFingerprint) return _smtpTransport;
  const { createTransport } = await import('nodemailer');
  // The pooled transport being replaced holds open SMTP connections.
  _smtpTransport?.close();
  _smtpTransport = createTransport({ ...to, pool: true, maxConnections: 3 });
  _smtpFingerprint = fp;
  return _smtpTransport;
}

/** Whose server is in force: the environment's, the one in Settings, or none. */
export function emailSource(): 'environment' | 'settings' | null {
  if (process.env.SMTP_HOST) return 'environment';
  return _settings ? 'settings' : null;
}

export function isEmailConfigured(): boolean {
  return emailSource() !== null;
}

/** Sends one message. Throws when SMTP is not configured or delivery fails. */
export async function sendEmail(msg: {
  to: string;
  /** Whose mail it is; the configured sender when absent. */
  from?: string;
  cc?: string;
  bcc?: string;
  subject: string;
  replyTo?: string;
  /** At least one of `html` and `text`. */
  html?: string;
  text?: string;
  attachments?: { filename: string; content: Buffer | string; contentType?: string }[];
}): Promise<void> {
  const to = connection();
  if (!to) {
    throw new Error(
      'Email is not configured: set the mail server in Settings, or SMTP_HOST in the environment',
    );
  }
  const transport = await getSmtpTransport(to);
  await transport.sendMail({ from: sender(), ...msg });
}

/** Test-only export — never import outside src/tests/. */
export const _internalForTests = {
  resetSmtpCacheForTests() {
    _smtpTransport = null;
    _smtpFingerprint = '';
  },
};
