import { describe, expect, it } from 'bun:test';
import { validateStepConfig } from '../../lib/flows/flow-step-schemas.js';
import { fillJson, fillText, fillUrl, forHtml } from '../../lib/flows/step-tokens.js';

const scope = {
  trigger: {
    record: {
      email: 'ana@example.com',
      name: '<b>Ana & Co</b>',
      total: 12.5,
      note: null,
      lines: [{ sku: 'A 1&x=2' }],
      at: new Date('2026-01-02T03:04:05Z'),
    },
  },
  output: { status: 200 },
};

describe('flow step tokens', () => {
  it('a token is the value its path names', () => {
    expect(fillText('To {{trigger.record.email}}, {{ output.status }}', scope)).toBe(
      'To ana@example.com, 200',
    );
    expect(fillText('{{trigger.record.lines.0.sku}}', scope)).toBe('A 1&x=2');
    expect(fillText('{{trigger.record.at}}', scope)).toBe('2026-01-02T03:04:05.000Z');
  });

  it('a null field is empty; a path with no value throws', () => {
    expect(fillText('[{{trigger.record.note}}]', scope)).toBe('[]');
    for (const path of [
      'trigger.record.nmae',
      'trigger.record.note.x',
      'trigger.constructor',
      'record.name',
    ]) {
      expect(() => fillText(`{{${path}}}`, scope)).toThrow(`{{${path}}} has no value`);
    }
  });

  it('a value is not read again for tokens', () => {
    expect(
      fillText('{{trigger.a}}', { trigger: { a: '{{output.secret}}' }, output: { secret: 's' } }),
    ).toBe('{{output.secret}}');
    expect(fillText('{{trigger.a}}', { trigger: { a: '$&$1' }, output: null })).toBe('$&$1');
  });

  it('is encoded for HTML and for a URL', () => {
    expect(fillText('<p>{{trigger.record.name}}</p>', scope, forHtml)).toBe(
      '<p>&lt;b&gt;Ana &amp; Co&lt;/b&gt;</p>',
    );
    expect(fillUrl('https://x.test/i?s={{trigger.record.lines.0.sku}}', scope)).toBe(
      'https://x.test/i?s=A%201%26x%3D2',
    );
    expect(fillUrl('{{trigger.u}}', { trigger: { u: 'https://x.test/a?b=1' }, output: null })).toBe(
      'https://x.test/a?b=1',
    );
  });

  it('refuses a value that would climb the path of a URL', () => {
    const at = (id: string) => ({ trigger: { record: { id } }, output: null });
    const url = 'https://x.test/v1/items/{{trigger.record.id}}/view';
    expect(fillUrl(url, at('a..b'))).toBe('https://x.test/v1/items/a..b/view');
    expect(() => fillUrl(url, at('..'))).toThrow('would change the address');
    expect(() => fillUrl(url, at('.'))).toThrow('would change the address');
    expect(() => fillUrl(url.replace('/{{', '/.{{'), at('.'))).toThrow('would change the address');
    expect(fillUrl('https://x.test/i?s={{trigger.record.id}}', at('..'))).toBe(
      'https://x.test/i?s=..',
    );
  });

  it('in JSON a lone token keeps the value’s kind', () => {
    expect(
      fillJson(
        { total: '{{trigger.record.total}}', to: ['<{{trigger.record.email}}>'], n: 1 },
        scope,
      ),
    ).toEqual({ total: 12.5, to: ['<ana@example.com>'], n: 1 });
  });

  it('a token that names neither trigger nor output is refused when the step is saved', () => {
    const mail = (to: string, body = 'x') =>
      validateStepConfig('send_email', { to, subject: 's', body });
    expect(mail('{{trigger.record.email}}').valid).toBe(true);
    expect(mail('{{record.email}}').errors).toEqual([
      'to: {{record.email}} is not a path that starts with trigger or output',
    ]);
    expect(mail('a@b.ro', 'Hi {{trigger.record.name | upper}}').valid).toBe(false);
    const hook = { url: 'https://x.test/{{trigger.record.id}}', body: { a: ['{{nope}}'] } };
    expect(validateStepConfig('webhook', hook).errors).toHaveLength(1);
    expect(validateStepConfig('webhook', { url: hook.url }).valid).toBe(true);
  });
});
