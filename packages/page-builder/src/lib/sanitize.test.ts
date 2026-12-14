/**
 * Page-builder value sanitisers.
 *
 * Svelte escapes interpolated values for HTML, which is not the same as escaping
 * them for the context they land in. Inside a `style="..."` attribute the
 * grammar is CSS, where `;` starts a new declaration. The field is typed by a
 * page-builder author, so it is an editor-to-admin escalation: the payload
 * fires when an admin opens the preview. (The canvas frames nothing, so no
 * frame address needs a sanitiser; see contract.test.ts.)
 */

import { describe, expect, it } from 'vitest';
import { safeCssColor, safeCssNumber } from './sanitize.js';

describe('safeCssColor', () => {
  it('passes the colour notations blocks actually use', () => {
    expect(safeCssColor('#fff', 'x')).toBe('#fff');
    expect(safeCssColor('#1e293b', 'x')).toBe('#1e293b');
    expect(safeCssColor('#11223344', 'x')).toBe('#11223344');
    expect(safeCssColor('rgb(1,2,3)', 'x')).toBe('rgb(1,2,3)');
    expect(safeCssColor('rgba(1,2,3,0.5)', 'x')).toBe('rgba(1,2,3,0.5)');
    expect(safeCssColor('hsl(200, 50%, 40%)', 'x')).toBe('hsl(200, 50%, 40%)');
    expect(safeCssColor('rebeccapurple', 'x')).toBe('rebeccapurple');
  });

  it('rejects a value that closes the declaration and adds another', () => {
    // The tracking-pixel payload: fires on preview, leaks the admin's IP.
    expect(safeCssColor('red; background-image: url(https://evil/track?id=1)', '#000')).toBe(
      '#000',
    );
  });

  it('rejects a url() even without a semicolon', () => {
    expect(safeCssColor('url(https://evil/x)', '#000')).toBe('#000');
  });

  it('rejects expression-like and escaped payloads', () => {
    expect(safeCssColor('expression(alert(1))', '#000')).toBe('#000');
    expect(safeCssColor('\\75 rl(https://evil)', '#000')).toBe('#000');
  });

  it('passes the theme notations the public renderer draws', () => {
    for (const v of [
      'var(--brand)',
      'var(--zv-bg, #f2f2f2)',
      'oklch(70% 0.1 200)',
      'oklch(0.7 0.1 200 / 50%)',
      'color-mix(in oklch, var(--brand) 40%, white)',
      'color-mix(in srgb, rgb(1 2 3) 20%, transparent)',
      'hwb(200 10% 20%)',
      'light-dark(#fff, #000)',
    ]) {
      expect(safeCssColor(v, 'x')).toBe(v);
    }
  });

  it('rejects a colour function that smuggles a declaration inside it', () => {
    // `[^)]` inside `rgb(...)` once let `;` and `url(` through.
    expect(safeCssColor('rgb(;background-image:url(https://evil/x)', '#000')).toBe('#000');
    expect(safeCssColor('rgb(1,2,3);color:red', '#000')).toBe('#000');
    expect(safeCssColor('var(--a);background:red', '#000')).toBe('#000');
  });

  it('rejects any call that is not a colour function, at any depth', () => {
    expect(safeCssColor('color-mix(in srgb, url(https://evil/x) 50%, red)', '#000')).toBe('#000');
    expect(safeCssColor('var(--a, image-set(https://evil/x))', '#000')).toBe('#000');
    expect(safeCssColor('rgb((1),2,3)', '#000')).toBe('#000');
    expect(safeCssColor('var(red)', '#000')).toBe('#000');
  });

  it('rejects a value that is not one balanced call', () => {
    expect(safeCssColor('rgb(1,2,3) rgb(4,5,6)', '#000')).toBe('#000');
    expect(safeCssColor('rgb(1,2,3', '#000')).toBe('#000');
    expect(safeCssColor('rgb(1,2,3))', '#000')).toBe('#000');
    expect(safeCssColor('oklch(70% 0.1 200 /* x */)', '#000')).toBe('#000');
    expect(safeCssColor("var(--a, 'x')", '#000')).toBe('#000');
  });

  it('falls back for non-strings, empties and absurd lengths', () => {
    expect(safeCssColor(undefined, '#000')).toBe('#000');
    expect(safeCssColor(null, '#000')).toBe('#000');
    expect(safeCssColor(42, '#000')).toBe('#000');
    expect(safeCssColor('   ', '#000')).toBe('#000');
    expect(safeCssColor('a'.repeat(101), '#000')).toBe('#000');
  });
});

describe('safeCssNumber', () => {
  it('keeps a number in range', () => {
    expect(safeCssNumber(24, 48, 0, 2000)).toBe(24);
    expect(safeCssNumber('24', 48, 0, 2000)).toBe(24);
  });

  it('clamps out-of-range values instead of emitting them', () => {
    expect(safeCssNumber(999999, 48, 0, 2000)).toBe(2000);
    expect(safeCssNumber(-5, 48, 0, 2000)).toBe(0);
  });

  it('falls back rather than letting a string through', () => {
    // `48px; background: url(...)` is the same injection as the colour one.
    expect(safeCssNumber('48px; background: url(https://evil)', 48, 0, 2000)).toBe(48);
    expect(safeCssNumber('nope', 48, 0, 2000)).toBe(48);
    expect(safeCssNumber(undefined, 48, 0, 2000)).toBe(48);
    expect(safeCssNumber(Number.NaN, 48, 0, 2000)).toBe(48);
    expect(safeCssNumber(Number.POSITIVE_INFINITY, 48, 0, 2000)).toBe(48);
  });
});
