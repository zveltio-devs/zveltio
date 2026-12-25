/** An SMTP server for a test: what is checked is what reached the wire. */

import { createServer, type Server } from 'node:net';

export interface SeenMail {
  auth: string;
  from: string;
  to: string;
  /** The message as sent, headers and body, still transfer-encoded. */
  data: string;
}

/** Answers just enough SMTP for one authenticated message, and keeps what arrived. */
export function smtpListener(seen: SeenMail[]): Promise<{ server: Server; port: number }> {
  const server = createServer((socket) => {
    const mail: SeenMail = { auth: '', from: '', to: '', data: '' };
    let body = false;
    let rest = '';
    socket.on('error', () => {});
    socket.write('220 test ESMTP\r\n');
    socket.on('data', (chunk) => {
      const lines = (rest + chunk.toString()).split('\r\n');
      rest = lines.pop() ?? '';
      for (const line of lines) {
        if (body) {
          if (line !== '.') {
            mail.data += `${line}\n`;
            continue;
          }
          body = false;
          seen.push({ ...mail });
          socket.write('250 queued\r\n');
        } else if (line.startsWith('EHLO')) socket.write('250-test\r\n250 AUTH PLAIN\r\n');
        else if (line.startsWith('AUTH PLAIN ')) {
          mail.auth = Buffer.from(line.slice(11), 'base64').toString();
          socket.write('235 ok\r\n');
        } else if (line.startsWith('MAIL FROM:')) {
          mail.from = line.slice(10);
          socket.write('250 ok\r\n');
        } else if (line.startsWith('RCPT TO:')) {
          mail.to = line.slice(8);
          socket.write('250 ok\r\n');
        } else if (line === 'DATA') {
          body = true;
          mail.data = '';
          socket.write('354 go\r\n');
        } else if (line === 'QUIT') socket.end('221 bye\r\n');
        else socket.write(line === 'STARTTLS' ? '502 not here\r\n' : '250 ok\r\n');
      }
    });
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: (server.address() as { port: number }).port });
    }),
  );
}
