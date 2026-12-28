import { expect, test } from '@playwright/test';

/**
 * The words of the Console and of the App are a file per language, and a
 * browser loads the person's own only: all nine in one file were most of what
 * the sign-in page downloaded.
 */
for (const [path, word, key, most] of [
  ['/admin/login', 'Parolă', '"common.save"', 1_000_000],
  ['/auth/login', 'Ai uitat parola', '"auth.sign_in"', 500_000],
] as const) {
  test(`${path} loads one language, the browser's`, async ({ browser }) => {
    const context = await browser.newContext({ locale: 'ro-RO' });
    const page = await context.newPage();
    const scripts: Promise<string>[] = [];
    page.on('response', (r) => {
      if (/\.js($|\?)/.test(r.url())) scripts.push(r.text().catch(() => ''));
    });
    await page.goto(path);
    await expect(page.locator('body')).toContainText(word);
    expect(await page.locator('html').getAttribute('lang')).toBe('ro');
    await page.waitForLoadState('networkidle');
    const texts = await Promise.all(scripts);
    expect(texts.filter((t) => t.includes(key) && t.includes(word))).toHaveLength(1);
    const size = texts.reduce((n, t) => n + t.length, 0);
    // Shown by the runner's log, to see it move.
    console.log(`${path}: ${Math.round(size / 1000)} KB of scripts`);
    expect(size).toBeLessThan(most);
    await context.close();
  });
}
