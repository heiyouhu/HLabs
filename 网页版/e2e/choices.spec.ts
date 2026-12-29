import { expect, test } from '@playwright/test';
import { seedModel, send, sse, stubChat } from './fixtures';
test('a branch keeps only the prefix, persists and leaves the original intact', async ({
  page,
}) => {
  await stubChat(page, sse('delta', { token: 'answer' }) + sse('done', { fullResponse: 'answer' }));
  await seedModel(page);
  await send(page, 'first');
  const actions = page.locator('.message-assistant .branch-btn');
  await expect(actions).toHaveCount(1);
  const parent = page.url();
  await send(page, 'second');
  await expect(actions).toHaveCount(2);
  await actions.first().click();
  await expect(page).not.toHaveURL(parent);
  await expect(page.locator('.message-user')).toHaveCount(1);
  await send(page, 'branch question');
  await expect(actions).toHaveCount(2);
  await page.reload();
  await expect(page.locator('#messages')).toContainText('branch question');
  await page.locator('.branch-back').click();
  await expect(page).toHaveURL(parent);
  await expect(page.locator('#messages')).toContainText('second');
  await expect(page.locator('#messages')).not.toContainText('branch question');
  await page.locator('.message-user .branch-btn').first().click();
  await expect(page.locator('.message-assistant')).toHaveCount(0);
  await expect(page.locator('.message-user')).toHaveCount(1);
});
test('two independent streams, retry, mobile layout and adoption', async ({ page }) => {
  await seedModel(page);
  await page.evaluate(async () => {
    const s = (window as any).HLabsStorage;
    const value = await s.getSetting('modelSettings');
    value.customProviders.push({
      id: 'alt',
      name: 'Second',
      baseUrl: 'http://127.0.0.1:9/v1',
      apiKey: 'mock',
      models: [{ id: 'alt-model', displayName: 'Other' }],
    });
    await s.setSetting('modelSettings', value);
  });
  await page.reload();
  const requests: string[] = [];
  await page.route('**/api/chat', (r) => {
    const { model, messages, apiKey } = r.request().postDataJSON();
    requests.push(model);
    expect(messages).toEqual([{ role: 'user', content: 'test question' }]);
    expect(apiKey).toBe(model === 'alt-model' ? 'mock' : 'e2e-key');
    if (model === 'alt-model' && requests.filter((m) => m === model).length === 1)
      return r.fulfill({ status: 503, json: { error: 'busy' } });
    return r.fulfill({
      contentType: 'text/event-stream',
      body: sse('delta', { token: model }) + sse('done', { fullResponse: model + ' result' }),
    });
  });
  await page.locator('#input-content').fill('test question');
  await page.locator('#tools-btn').click();
  await page.locator('#tools-menu-compare').click();
  const dialog = page.locator('.compare-dialog');
  await dialog.locator('.compare-models input').last().check();
  await dialog.locator('.compare-primary').click();
  const cards = dialog.locator('article');
  await expect(cards.first()).toContainText('e2e-model result');
  await expect(cards.last()).toContainText('busy');
  await cards.last().getByText('重试').click();
  await expect(cards.last()).toContainText('alt-model result');
  expect(requests.filter((m) => m === 'e2e-model')).toHaveLength(1);
  await page.setViewportSize({ width: 390, height: 780 });
  expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await cards.last().getByText('采用并继续').click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('#input-content')).toBeEmpty();
  await expect(page.locator('#model-control-label')).toHaveText('Other');
  await expect(page.locator('.message-assistant')).toContainText('alt-model result');
  await page.reload();
  await expect(page.locator('.message-assistant')).toHaveCount(1);
  await expect(page.locator('.message-assistant')).toContainText('alt-model result');
});
test('device profile latency cannot hold the local first paint', async ({ page }) => {
  let release = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  await page.route('**/api/sync/device', async (r) => {
    await gate;
    await r.fulfill({ status: 403, json: { enabled: false } });
  });
  try {
    await page.goto('/');
    await expect(page.locator('.setup-connect-btn')).toBeVisible({ timeout: 2000 });
  } finally {
    release();
  }
});
