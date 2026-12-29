import { test, expect, type Page } from '@playwright/test';
import { seedModel, send, sse } from './fixtures';

async function settings(page: Page) {
  if (await page.locator('#nav-toggle').isVisible()) {
    if ((page.viewportSize()?.width ?? 900) < 700) await page.locator('#nav-toggle').click();
  }
  await page.locator('.hp-trigger').click();
  await page.locator('.hp-menu').getByRole('button', { name: '设置', exact: true }).click();
  await page.locator('.settings-nav-list [data-panel="internet"]').click();
}
test('search preferences, diagnostic, private key isolation and one-shot research', async ({
  page,
}) => {
  await seedModel(page);
  await page.route('**/api/research/probe', (r) => {
    expect(r.request().postDataJSON()).toEqual({ searchProvider: 'bing' });
    return r.fulfill({ json: { engine: 'bing', count: 1, elapsedMs: 123 } });
  });
  await settings(page);
  await page.locator('#ws-key').fill('local-only-test');
  await page.locator('#ws-key-save').click();
  await page.locator('#ws-provider').selectOption('bing');
  await page.locator('#ws-test').click();
  await expect(page.locator('#ws-result')).toContainText('123 ms');
  await page.locator('#ws-mode').selectOption('always');
  await page.locator('#ws-depth').selectOption('quick');
  await page.locator('#ws-clarify').uncheck();
  await page.locator('#ws-enabled').check();
  await page.locator('.settings-close').click();
  await page.reload();
  await expect(page.locator('#search-active-btn')).toBeVisible();
  let clarifications = 0;
  await page.route('**/api/research/clarify', (r) => {
    clarifications++;
    return r.fulfill({ json: { questions: [] } });
  });
  const requests: Record<string, unknown>[] = [];
  const hits = [
    { title: 'Firefox release', url: 'https://mozilla.org/news', content: 'browser update' },
    { title: 'Web APIs', url: 'https://example.org/api', content: 'documentation' },
  ];
  await page.route('**/api/chat', (r) => {
    requests.push(r.request().postDataJSON());
    return r.fulfill({
      headers: { 'content-type': 'text/event-stream' },
      body:
        sse('search_planning', { engine: 'bing' }) +
        sse('search_plan', { queries: ['Firefox', 'Web APIs'] }) +
        sse('search_progress', { round: 0, totalResults: 2, results: hits }) +
        sse('search_organizing', { totalResults: 2, keySources: hits }) +
        sse('delta', { token: '资料 [1]' }) +
        sse('done', {
          fullResponse: '资料 [1]',
          keySources: hits,
          searchResultCount: 2,
          researchRounds: 1,
        }),
    });
  });
  await send(page, 'search');
  await expect(page.locator('.view-search-results-btn').first()).toBeVisible();
  expect(requests[0]).toMatchObject({
    searchProvider: 'bing',
    forceSearch: true,
    searchEnabled: true,
  });
  expect(requests[0].searchApiKey).toBeUndefined();
  await page.locator('#tools-btn').click();
  await page.locator('#tools-menu-research').click();
  await expect(page.getByText(/深度研究已就绪/)).toHaveCount(0);
  await send(page, 'research');
  await expect(page.locator('.view-search-results-btn')).toHaveCount(2);
  expect(clarifications).toBe(0);
  expect(requests[1]).toMatchObject({
    deepResearch: true,
    forceSearch: false,
    researchDepth: 'quick',
    searchProvider: 'bing',
  });
  expect(requests[1].searchApiKey).toBeUndefined();
  await page.reload();
  await expect(page.locator('.ws-queries').last()).toContainText('Firefox');
  await page.locator('.view-search-results-btn').last().click();
  await page.locator('.ws-filter input').fill('mozilla');
  await expect(page.locator('.search-result-card:visible')).toHaveCount(1);
  await expect(page.locator('.search-result-card:visible')).toContainText('Firefox');
  await page.keyboard.press('Escape');
  await expect(page.locator('#search-results-drawer')).toBeHidden();
});
test('mobile search panel and key removal', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await seedModel(page);
  await settings(page);
  await page.locator('#ws-provider').selectOption('tavily');
  await page.locator('#ws-key').fill('temporary');
  await page.locator('#ws-key-save').click();
  await expect(page.locator('#ws-key')).toHaveValue('');
  await page.locator('#ws-key-clear').click();
  await expect(page.locator('#ws-key-clear')).toBeHidden();
  expect(
    await page.locator('.ws-settings').evaluate((el) => el.scrollWidth <= el.clientWidth + 1)
  ).toBe(true);
});
