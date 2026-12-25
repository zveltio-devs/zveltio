import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * `@zveltio/ui`'s `RichText` marks authored text with `prose`, a class that
 * exists only with Tailwind's typography plugin. Without it a published page
 * drew its headings and lists as plain text. Studio needs the same plugin: the
 * page editor's canvas has to show what the site will.
 */
describe.each(['client', 'studio'])('%s stylesheet', (app) => {
  it('loads the plugin that styles rich text', () => {
    const css = readFileSync(join(import.meta.dirname, '../..', app, 'src/app.css'), 'utf8');
    expect(css).toContain("@plugin '@tailwindcss/typography'");
  });
});
