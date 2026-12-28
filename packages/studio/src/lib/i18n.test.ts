import { afterEach, expect, it } from 'vitest';
import { createI18n, say } from '@zveltio/ui/messages';
import { i18n, labelText, m } from './i18n.svelte.js';

afterEach(() => i18n.setLocale('en'));

it('marks the page with the language it is in, and keeps the choice', async () => {
  expect(document.documentElement.lang).toBe(i18n.locale);
  await i18n.setLocale('ro');
  expect(document.documentElement.lang).toBe('ro');
  expect(localStorage.getItem('zveltio-locale')).toBe('ro');
  expect(m['common.save']()).toBe('Salvează');
  await i18n.setLocale('no-such');
  expect(document.documentElement.lang).toBe('ro');
});

it('a key that is no message is not one, whatever it is called', () => {
  expect(m['no.such.key']).toBeUndefined();
  expect(m.toString).toBeUndefined();
  expect(labelText('constructor')).toBe('constructor');
  expect(labelText('common.save')).toBe('Save');
});

it('fills in what it is given and leaves a token of a template as it is', () => {
  expect(say('{a} and {b}, {{name}}', { a: 1, name: 'x' }, 'en')).toBe('1 and {b}, {{name}}');
  expect(m['content.pages.record.hint']?.()).toContain('{{field}}');
});

it('picks the form a number takes in the language', () => {
  const files = {
    declarations: ['local n = count: plural'],
    match: { 'n=one': '{count} fișier', 'n=few': '{count} fișiere', 'n=*': '{count} de fișiere' },
  };
  expect([1, 2, 19, 20, 101].map((count) => say(files, { count }, 'ro'))).toEqual([
    '1 fișier',
    '2 fișiere',
    '19 fișiere',
    '20 de fișiere',
    '101 fișiere',
  ]);
});

it('loads one language, the last one chosen, and stays where it is when one does not come', async () => {
  const asked: string[] = [];
  const later: Record<string, (texts: unknown) => void> = {};
  const file = (l: string) => () => {
    asked.push(l);
    return new Promise((resolve) => {
      later[l] = resolve;
    });
  };
  localStorage.setItem('zveltio-locale', 'ro');
  const one = createI18n({
    '/m/en.json': file('en'),
    '/m/ro.json': file('ro'),
    '/m/fr.json': file('fr'),
    '/m/de.json': () => Promise.reject(new Error('offline')),
  });
  expect(asked).toEqual(['ro']);
  later.ro?.({ hi: 'salut' });
  await one.i18n.ready;
  expect(one.m.hi?.()).toBe('salut');

  const fr = one.i18n.setLocale('fr');
  const en = one.i18n.setLocale('en');
  later.en?.({ hi: 'hello' });
  await en;
  later.fr?.({ hi: 'bonjour' });
  await fr;
  expect([one.i18n.locale, one.m.hi?.()]).toEqual(['en', 'hello']);

  await expect(one.i18n.setLocale('de')).rejects.toThrow('offline');
  expect([one.i18n.locale, one.m.hi?.()]).toEqual(['en', 'hello']);
});

it('opens in English when the language of the browser does not come', async () => {
  localStorage.setItem('zveltio-locale', 'ro');
  const one = createI18n({
    '/m/en.json': async () => ({ hi: 'hello' }),
    '/m/ro.json': () => Promise.reject(new Error('gone')),
  });
  await one.i18n.ready;
  expect([one.i18n.locale, one.m.hi?.()]).toEqual(['en', 'hello']);
});
