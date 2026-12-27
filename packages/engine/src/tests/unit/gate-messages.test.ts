/** What `check-messages` refuses (scripts/lib/messages.ts). */

import { describe, expect, test } from 'bun:test';
import { bracketed, formsOf, pluralProblems } from '../../../../../scripts/lib/messages.js';

const counted = (forms: Record<string, string>) => ({
  declarations: ['local nPlural = n: plural'],
  match: Object.fromEntries(Object.entries(forms).map(([k, v]) => [`nPlural=${k}`, v])),
});

describe('a text that counts', () => {
  test('needs the forms its language uses for whole numbers', () => {
    expect(formsOf('en')).toEqual(['one']);
    expect(formsOf('hu')).toEqual(['one']);
    expect(formsOf('ro')).toEqual(['few', 'one']);
    // `other` is for fractions in Polish, so `*` stands for `many`.
    expect(formsOf('pl')).toEqual(['few', 'one']);
  });

  test('passes with all of them, in every language', () => {
    expect(
      pluralProblems({
        en: { a: counted({ one: '{n} file', '*': '{n} files' }), b: 'Files' },
        ro: { a: counted({ one: '{n} fișier', few: '{n} fișiere', '*': '{n} de fișiere' }) },
      }),
    ).toEqual([]);
  });

  test('is refused with a form missing, or `other` in place of `*`', () => {
    expect(
      pluralProblems({ ro: { a: counted({ one: '{n} rând', '*': '{n} de rânduri' }) } }),
    ).toEqual(['ro.json: "a" has no "nPlural=few"']);
    expect(pluralProblems({ en: { a: counted({ one: '{n} row', other: '{n} rows' }) } })).toEqual([
      'en.json: "a" has no "nPlural=*"',
    ]);
  });

  test('is refused when another language has one text for every number', () => {
    expect(
      pluralProblems({
        en: { a: counted({ one: '{n} row', '*': '{n} rows' }) },
        ro: { a: '{n} rânduri' },
      }),
    ).toEqual(['ro.json: "a" is one text here and has forms in another language']);
  });

  test('is refused when it never shows the number, or is a list', () => {
    expect(pluralProblems({ en: { a: counted({ one: 'a row', '*': 'rows' }) } })).toEqual([
      'en.json: "a" never shows {n}',
    ]);
    expect(pluralProblems({ en: { a: [counted({ '*': '{n}' })] } })).toEqual([
      'en.json: "a" is neither a text nor an object with "match"',
    ]);
  });

  test('is not written with an ending in brackets', () => {
    expect(bracketed({ pl: { a: '{n} reguł(y)' }, en: { b: 'Status (all)', c: 'f(x)' } })).toEqual([
      'pl.json: "a" writes "reguł(y)" for one and for many',
    ]);
  });
});
