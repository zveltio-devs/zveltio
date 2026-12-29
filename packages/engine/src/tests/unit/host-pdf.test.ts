/**
 * `host.pdf` (ADR 0062 step 5): the engine's renderer for an action, gated on
 * `documents`, with the extension's arguments checked before a worker sees them.
 */

import { describe, expect, it } from 'bun:test';
import { gateInternals } from '../../lib/extensions/capabilities.js';
import { actionHostCall, hostPdf } from '../../lib/extensions/actions.js';
import type { ActionHost } from '@zveltio/sdk/extension';

gateInternals('ext-pdf', {}, ['documents']);
gateInternals('ext-nopdf', {}, ['files']);

const status = async (p: Promise<unknown>) => {
  try {
    await p;
    return 0;
  } catch (err) {
    return (err as { status?: number }).status ?? -1;
  }
};

describe('host.pdf.render', () => {
  it('renders the HTML to PDF bytes for an extension holding documents', async () => {
    const pdf = await hostPdf('ext-pdf').render('<h1>Invoice 1</h1><p>Total 10</p>', {
      pageSize: 'A5',
      orientation: 'landscape',
      margin: 20,
    });
    expect(pdf).toBeInstanceOf(Uint8Array);
    expect(new TextDecoder().decode(pdf.subarray(0, 5))).toBe('%PDF-');
  });

  it('takes a till roll as a page size', async () => {
    const pdf = await hostPdf('ext-pdf').render('<p>x</p>', { pageSize: '80mm' });
    expect(new TextDecoder().decode(pdf.subarray(0, 5))).toBe('%PDF-');
  });

  it('refuses an extension without documents', async () => {
    expect(await status(hostPdf('ext-nopdf').render('<p>x</p>'))).toBe(403);
  });

  it('refuses arguments the renderer does not know', async () => {
    const r = hostPdf('ext-pdf');
    expect(await status(r.render(42 as unknown as string))).toBe(400);
    expect(await status(r.render('x'.repeat(5 * 1024 * 1024 + 1)))).toBe(413);
    for (const bad of [
      { pageSize: 'B5' },
      { orientation: 'up' },
      { margin: -1 },
      { margin: '9' },
      { url: 'http://x' },
      [],
    ]) {
      expect(await status(r.render('<p>x</p>', bad as never))).toBe(400);
    }
  });

  it('answers a worker action through actionHostCall', async () => {
    const host = { pdf: hostPdf('ext-pdf') } as unknown as ActionHost;
    const pdf = (await actionHostCall(host, 'pdf.render', ['<p>x</p>'])) as Uint8Array;
    expect(new TextDecoder().decode(pdf.subarray(0, 5))).toBe('%PDF-');
  });
});
