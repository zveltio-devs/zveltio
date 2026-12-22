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
import { safeCssNumber } from './sanitize.js';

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
