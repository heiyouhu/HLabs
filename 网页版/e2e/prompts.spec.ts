import { expect, test } from '@playwright/test';
import { seedModel } from './fixtures';

test('a saved prompt can be expanded with variables from the composer', async ({ page }) => {
  await seedModel(page);
  await page.locator('#settings-btn').click();
  await page.locator('button[data-panel="prompts"]').click();
  await page.locator('#prompt-new').click();
  await page.locator('#prompt-field-name').fill('提示词回归');
  await page.locator('#prompt-field-command').fill('outline');
  await page.locator('#prompt-field-body').fill('请为 {{topic}} 写一个提纲。');
  await page.locator('[data-prompt-editor="save"]').click();
  await expect(page.locator('#prompt-list')).toContainText('/outline');
  await page.locator('.settings-close').click();

  const composer = page.locator('#input-content');
  await composer.fill('/out');
  await page.locator('#slash-menu [role="option"]').click();
  await page.locator('[data-var="topic"]').fill('本地应用');
  await page.locator('[data-prompt-editor="apply"]').click();
  await expect(composer).toBeFocused();
  await expect(composer).toHaveText('请为 本地应用 写一个提纲。');
});

test('escape closes the prompt editor and leaves settings open', async ({ page }) => {
  await seedModel(page);
  await page.locator('#settings-btn').click();
  await page.locator('button[data-panel="prompts"]').click();
  await page.locator('#prompt-new').click();
  await page.locator('#prompt-field-name').fill('提示词回归');
  await page.locator('#prompt-field-command').fill('esc-edit');
  await page.locator('#prompt-field-body').fill('正文');
  await page.locator('[data-prompt-editor="save"]').click();
  await expect(page.locator('.prompt-editor')).toHaveCount(0);
  await page.locator('[data-prompt-action="edit"]').click();

  const editor = page.locator('.prompt-editor-card');
  await expect(editor).toHaveAttribute('aria-label', '编辑提示词');
  await page.keyboard.press('Escape');
  await expect(page.locator('.prompt-editor')).toHaveCount(0);
  await expect(page.locator('#settings-modal')).toHaveClass(/open/);
});
