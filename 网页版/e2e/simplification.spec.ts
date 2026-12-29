import { expect, test } from '@playwright/test';
import { seedModel } from './fixtures';

test('welcome keeps one mode switch and hides a composer that cannot work yet', async ({
  page,
}) => {
  await page.goto('/');
  await expect(page.locator('#mode-capsule')).toBeVisible();
  await expect(page.locator('.welcome-modes')).toHaveCount(0);
  await expect(page.locator('.setup-wizard')).toBeVisible();
  await expect(page.locator('.setup-wizard button')).toHaveCount(1);
  await expect(page.locator('#input-area')).toBeHidden();
});

test('retired libraries stay absent on mobile and composer attachments remain', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await expect(page.locator('#sidebar')).toHaveClass(/collapsed/);
  await page.locator('#nav-toggle').click();
  await expect(page.locator('#sidebar')).not.toHaveClass(/collapsed/);
  await expect(
    page.locator(
      '#kb-trigger,#kb-view,#kb-upload-input,#prompt-new,[data-panel="prompts"],[data-work-panel="prompts"]'
    )
  ).toHaveCount(0);
  await expect(page.locator('#file-input')).toHaveCount(1);
  await page.locator('#sidebar-scrim').click({ position: { x: 370, y: 400 } });
  await expect(page.locator('#sidebar')).toHaveClass(/collapsed/);
});

test('first-run connects a cloud provider and returns to a ready composer', async ({ page }) => {
  await page.route('**/api/providers/test', (route) => route.fulfill({ json: { success: true } }));
  await page.goto('/');
  await page.locator('.setup-connect-btn').click();
  await expect(page.locator('.setup-flow')).toBeVisible();
  await expect(page.locator('.settings-nav')).toBeHidden();

  await page.locator('[data-setup-provider="deepseek"]').click();
  await expect(page.locator('#setup-api-key')).toBeVisible();
  await page.locator('#setup-api-key').fill('sk-e2e');
  await page.locator('[data-setup-action="connect"]').click();

  await expect(page.locator('#settings-modal')).not.toHaveClass(/open/);
  await expect(page.locator('.setup-wizard')).toHaveCount(0);
  await expect(page.locator('#input-area')).toBeVisible();
  await expect(page.locator('#model-control-label')).toHaveText('deepseek-chat');
  await expect(page.locator('#search-active-btn')).toBeHidden();
  await expect(page.locator('#depth-control-btn')).toHaveCount(0);
  const visibleControls = await page
    .locator('.input-bottom button:visible')
    .evaluateAll((nodes) => nodes.map((node) => node.id));
  expect(visibleControls).toEqual(['tools-btn', 'model-control-btn', 'send-btn']);
});

test('a failed connection test keeps the wizard open with an inline, retryable error', async ({
  page,
}) => {
  let calls = 0;
  await page.route('**/api/providers/test', (route) => {
    calls += 1;
    return route.fulfill({
      json: calls === 1 ? { success: false, error: 'invalid API key' } : { success: true },
    });
  });
  await page.goto('/');
  await page.locator('.setup-connect-btn').click();
  await page.locator('[data-setup-provider="openai"]').click();
  await page.locator('#setup-api-key').fill('sk-wrong');
  await page.locator('[data-setup-action="connect"]').click();
  await expect(page.locator('#setup-feedback')).toBeVisible();
  await expect(page.locator('#setup-feedback')).toContainText('invalid API key');
  await expect(page.locator('#settings-modal')).toHaveClass(/open/);
  await expect(page.locator('[data-setup-action="connect"]')).toBeEnabled();
  await expect(page.locator('[data-setup-action="connect"]')).toHaveText('测试并开始使用');
  await expect(page.locator('#input-area')).toBeHidden();

  await page.locator('[data-setup-action="connect"]').click();
  await expect(page.locator('#settings-modal')).not.toHaveClass(/open/);
  await expect(page.locator('#input-area')).toBeVisible();
  await expect(page.locator('#model-control-label')).toHaveText('gpt-4o-mini');
});

test('first-run can discover a local model without asking for an API key', async ({ page }) => {
  await page.route('**/api/providers/local', (route) =>
    route.fulfill({
      json: {
        providers: [
          {
            id: 'ollama',
            name: 'Ollama',
            baseUrl: 'http://127.0.0.1:11434/v1',
            models: [{ id: 'llama3.2', displayName: 'llama3.2' }],
          },
        ],
        errors: [],
      },
    })
  );
  await page.goto('/');
  await page.locator('.setup-connect-btn').click();
  await page.locator('[data-setup-provider="ollama"]').click();
  await expect(page.locator('#setup-api-key')).toHaveCount(0);
  await page.locator('[data-setup-action="discover"]').click();
  await expect(page.locator('#settings-modal')).not.toHaveClass(/open/);
  await expect(page.locator('#input-area')).toBeVisible();
  await expect(page.locator('#model-control-label')).toHaveText('llama3.2');
});

test('web search is opt-in from the add menu and enabled tools become removable chips', async ({
  page,
}) => {
  await seedModel(page);
  await page.goto('/');
  await expect(page.locator('#search-toggle-btn')).toBeHidden();
  await expect(page.locator('#search-active-btn')).toBeHidden();

  await page.locator('#tools-btn').click();
  await page.locator('#search-toggle-btn').click();
  await expect(page.locator('#search-active-btn')).toBeVisible();
  await expect(page.locator('#tools-menu-research')).toBeEnabled();

  await page.locator('#tools-btn').click();
  await page.locator('#search-active-btn').click();
  await expect(page.locator('#search-active-btn')).toBeHidden();

  await page.locator('#model-control-btn').click();
  await expect(page.locator('#mode-control-menu')).toContainText('推理强度');
});

test('a legacy web-search opt-in survives the new default-off setting', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('hlabs_smart_search', '1');
  });
  await seedModel(page);
  await page.goto('/');
  await expect
    .poll(() => page.evaluate(() => Boolean((window as any).__appState?.webSearch?.enabled)))
    .toBe(true);
  await expect(page.locator('#search-active-btn')).toBeVisible();
});

test('mobile settings uses a category list, drills into one panel, and returns', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await page.locator('#nav-toggle').click();
  await page.locator('.hp-trigger').click();
  await page.locator('.hp-menu').getByRole('button', { name: '设置', exact: true }).click();

  await expect(page.locator('.settings-nav-group-label')).toHaveCount(5);
  await expect(page.locator('.settings-nav')).toBeVisible();
  await expect(page.locator('.settings-main')).toBeHidden();

  await page.locator('.settings-nav-list [data-panel="models"]').click();
  await expect(page.locator('.settings-main')).toBeVisible();
  await expect(page.locator('.settings-mobile-back')).toBeVisible();
  await expect(page.locator('.settings-close')).toBeVisible();

  await page.locator('.settings-mobile-back').click();
  await expect(page.locator('.settings-nav')).toBeVisible();
  await expect(page.locator('.settings-main')).toBeHidden();
});
