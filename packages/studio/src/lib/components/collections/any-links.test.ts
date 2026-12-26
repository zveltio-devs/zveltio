import { describe, expect, it } from 'vitest';
import { linkTargets, parseLinkText } from './any-links.js';
import { asWritten, changed, seed } from './record-form.js';

describe('an m2a field in Studio (ADR 0090)', () => {
  const all = [
    { name: 'invoices' },
    { name: 'clients' },
    { name: 'user', is_system: true },
    { name: 'remote', source_type: 'virtual' },
  ];

  it('offers the collections it names, or every one with rows of its own', () => {
    const names = (options?: Record<string, unknown>) =>
      linkTargets({ options }, all).map((c) => c.name);
    expect(names({ related_collections: ['clients', 'remote'] })).toEqual(['clients']);
    expect(names()).toEqual(['invoices', 'clients']);
  });

  it('reads a filter with a record and one without', () => {
    expect(parseLinkText('invoices:7')).toEqual({ collection: 'invoices', id: '7' });
    expect(parseLinkText('invoices')).toEqual({ collection: 'invoices', id: '' });
  });

  it('is held by the form as the links themselves, and sent only when they change', () => {
    const f = { name: 'about', type: 'm2a' };
    const links = [{ collection: 'invoices', id: '7' }];
    const { about } = seed([f], { id: 'r', about: links });
    expect(about).toEqual(links);
    expect(changed(about, [...links])).toBe(false);
    expect(changed([], links)).toBe(true);
    expect(asWritten(f, about)).toEqual(links);
  });
});
