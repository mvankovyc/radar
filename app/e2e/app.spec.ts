import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';

/**
 * The built app on a phone viewport. api.github.com is answered from e2e/site-data (synthetic data
 * from `radar export --fixture`); any other outside request fails the test.
 */
const DIR = join(import.meta.dirname, 'site-data');
const PREFIX = 'https://api.github.com/repos/owner/content/contents/site-data/';

async function connect(page: Page): Promise<string[]> {
  const outside: string[] = [];
  await page.route('**/*', async (route) => {
    const url = route.request().url();
    if (url.startsWith('http://localhost:4174/')) return route.continue();
    if (url.startsWith(PREFIX)) {
      const path = url.slice(PREFIX.length).split('?')[0] ?? '';
      try {
        return await route.fulfill({ status: 200, contentType: 'application/json', body: readFileSync(join(DIR, ...path.split('/')), 'utf8') });
      } catch {
        return route.fulfill({ status: 404, body: '' });
      }
    }
    outside.push(url);
    return route.abort();
  });
  await page.goto('./');
  await page.getByLabel('Content repository (owner/name)').fill('owner/content');
  await page.getByLabel('GitHub token').fill('github_pat_TESTTOKEN0000000000');
  await page.getByRole('button', { name: 'Connect and download' }).click();
  await expect(page.getByRole('status').filter({ hasText: /Updated|Up to date/ })).toBeVisible();
  return outside;
}

test('connect, read every section and the configuration on a phone screen', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  const outside = await connect(page);

  await expect(page.getByRole('heading', { name: 'AI Engineering Research Radar' })).toBeVisible();
  for (const title of ['Daily Pulse', 'Wednesday Deep Dive', 'Saturday Intelligence', 'Sunday Lab']) {
    await expect(page.getByRole('heading', { name: title })).toBeVisible();
  }
  await expect(page.getByText('synthetic test data')).toBeVisible();

  await page.getByRole('navigation', { name: 'Sections' }).getByRole('link', { name: 'Daily' }).click();
  await expect(page.locator('article h1')).toContainText('Daily Pulse: 2026-12-20');
  await page.getByRole('link', { name: 'Wednesday' }).click();
  await expect(page.locator('article')).toBeVisible();
  await page.getByRole('link', { name: 'Sunday' }).click();
  await expect(page.getByRole('heading', { name: /Your progress/ })).toBeVisible();

  await page.getByRole('link', { name: 'Config' }).click();
  await expect(page.getByRole('heading', { name: 'Expenses' })).toBeVisible();
  await expect(page.getByText('Paid calls allowed')).toBeVisible();

  // No sideways scrolling on a 360 px screen.
  const wide = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(wide).toBeLessThanOrEqual(360);
  expect(outside).toEqual([]);
  expect(errors).toEqual([]);
});

test('reads from the phone when offline, and disconnect removes everything', async ({ page }) => {
  await connect(page);
  // Offline: GitHub can no longer be reached (the newest route wins over the fake GitHub).
  await page.route(`${PREFIX}**`, (route) => route.abort('internetdisconnected'));
  await page.getByRole('button', { name: 'Refresh' }).click();
  await expect(page.getByRole('alert')).toContainText('No connection to GitHub');
  await page.getByRole('navigation', { name: 'Sections' }).getByRole('link', { name: 'Daily' }).click();
  await expect(page.locator('article h1')).toContainText('Daily Pulse: 2026-12-20');

  await page.getByRole('link', { name: 'Settings' }).click();
  page.once('dialog', (d) => { void d.accept(); });
  await page.getByRole('button', { name: 'Disconnect' }).click();
  await expect(page.getByRole('button', { name: 'Connect and download' })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('button', { name: 'Connect and download' })).toBeVisible();
});
