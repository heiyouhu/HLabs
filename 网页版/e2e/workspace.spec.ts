import { expect, test } from '@playwright/test';
import { seedModel, send, sse, stubChat } from './fixtures';

test('sidebar, starter and menu controls work without sending a turn', async ({ page }) => {
  await seedModel(page);
  await page.goto('/');
  const picker = page.locator('#workspace-switch');
  await picker.click();
  await expect(page.locator('#workspace-options')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(picker).toBeFocused();
  await expect(page.locator('#workspace-options')).toBeHidden();
  await page.locator('[aria-controls="project-fold"]').click();
  await expect(page.locator('#project-select')).toBeVisible();
  await page.locator('#tools-btn').click();
  const input = await page.locator('.input-wrapper').boundingBox();
  const menu = page.locator('#tools-menu');
  await expect
    .poll(async () => Math.abs(input!.width - (await menu.boundingBox())!.width))
    .toBeLessThan(4);
  const tools = await menu.boundingBox();
  expect(tools!.y).toBeGreaterThan(input!.y + input!.height);
  await page.locator('#tools-btn').click();
  await page.locator('#model-control-btn').click();
  const slider = page.locator('.depth-scale input');
  await slider.press('Home');
  await expect(slider).toHaveValue('0');
  await slider.press('End');
  await expect(slider).toHaveValue((await slider.getAttribute('max'))!);
  await page.locator('[data-section="model"]').click();
  await expect(page.locator('[data-model="e2e-model"]')).toBeVisible();
  await page.locator('[data-model="e2e-model"]').click();
  const prompt = page.locator('.starters button').first();
  const text = await prompt.innerText();
  expect(text).toContain('文档');
  await prompt.click();
  await expect(page.locator('#input-content')).toHaveText(text);
  await expect(prompt).toBeHidden();
});

test('collapsed desktop sidebar buttons sit outside the titlebar drag strip', async ({ page }) => {
  await page.addInitScript(() => {
    try {
      localStorage.setItem('hlabs_sidebar_collapsed', '1');
    } catch {
      // The initial blank page may not have storage access.
    }
    document.addEventListener('DOMContentLoaded', () =>
      document.documentElement.classList.add('hlabs-mac')
    );
  });
  await page.goto('/');
  await expect(page.locator('#sidebar')).toHaveClass(/collapsed/);
  const layout = await page.evaluate(() => {
    const main = document.querySelector('#main-area')!;
    const drag = getComputedStyle(main, '::before');
    return {
      navRight: document.querySelector('.nav-float')!.getBoundingClientRect().right,
      dragLeft: main.getBoundingClientRect().left + parseFloat(drag.left),
      dragMode: drag.getPropertyValue('-webkit-app-region'),
    };
  });
  expect(layout.dragMode).toBe('drag');
  expect(layout.dragLeft).toBeGreaterThanOrEqual(layout.navRight);

  await page.locator('#nav-toggle').click();
  await expect(page.locator('#sidebar')).not.toHaveClass(/collapsed/);
  await page.locator('#sidebar-toggle').click();
  await expect(page.locator('#sidebar')).toHaveClass(/collapsed/);
});

test('a pin survives reload and can be removed without deleting the original chat', async ({
  page,
}) => {
  await stubChat(page, sse('delta', { token: '收到' }) + sse('done', { fullResponse: '收到' }));
  await seedModel(page);
  await send(page, '置顶测试');
  await expect(page.locator('.message-assistant').last()).toContainText('收到');
  const row = page.locator('#history-list .history-item.active');
  await row.hover();
  await row.locator('.pin-btn').click();
  await expect(page.locator('#pin-list button').first()).toBeVisible();
  await page.reload();
  await page.locator('[aria-controls="pin-list"]').click();
  await page.locator('#pin-list button:last-child').click();
  await expect(page.locator('#pin-list button')).toHaveCount(0);
  await expect(page.locator('#history-list .history-item').first()).toBeVisible();
});

test('narrow windows keep tools, model depth and comparison reachable', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 740 });
  await seedModel(page);
  await page.goto('/');
  await page.locator('#tools-btn').click();
  await expect(page.locator('#tools-menu-attach')).toBeInViewport();
  await expect(page.locator('#tools-menu-compare')).toBeInViewport();
  await page.locator('#model-control-btn').click();
  await expect(page.locator('.depth-scale input')).toBeInViewport();
  await expect(page.locator('#tools-menu')).toBeHidden();
  expect(await page.evaluate(() => document.body.scrollWidth)).toBeLessThanOrEqual(390);
});

test('highest effort, finished answer and reopened history', async ({ page }) => {
  await seedModel(page);
  await page.goto('/');
  await page.locator('#model-control-btn').click();
  const slider = page.locator('.depth-scale input');
  const scale = page.locator('.depth-scale');
  const particles = () =>
    page.evaluate(() => {
      const el = document.querySelector('.depth-scale i');
      if (!el) return null;
      const style = getComputedStyle(el, '::after');
      return {
        image: style.backgroundImage,
        opacity: style.opacity,
        animation: style.animationName,
      };
    });
  await expect(scale).toHaveClass(/depth-motion/);
  await slider.press('End');
  await expect(page.locator('#depth-caption')).toHaveText('Max');
  await expect(slider).toHaveAttribute('aria-valuetext', 'Max');
  await expect(scale).toHaveClass(/at-maximum/);
  await expect.poll(async () => (await particles())?.opacity).toBe('1');
  expect((await particles())?.image).toContain('radial-gradient');
  expect((await particles())?.animation).toContain('stellar');
  await slider.press('Home');
  await expect(scale).not.toHaveClass(/at-maximum/);
  await expect.poll(async () => (await particles())?.opacity).toBe('0');
  await slider.press('End');
  await expect(scale).toHaveClass(/at-maximum/);
  await page.locator('#model-control-btn').click();
  await stubChat(
    page,
    sse('thinking', { token: '正在核对当前项目的设置。' }) +
      sse('delta', { token: '已核对完成。' }) +
      sse('done', { fullResponse: '已核对完成。' })
  );
  await send(page, '请检查设置');
  const answer = page.locator('.message-assistant').last();
  for (let pass = 0; pass < 2; pass++) {
    await expect(answer).toContainText('已核对完成。');
    const process = answer.locator('.process-timeline');
    await expect(process).toBeVisible();
    await expect(process).toHaveJSProperty('open', false);
    await process.locator('summary').click();
    await expect(process.locator('.process-step-text')).toBeVisible();
    if (!pass) {
      await page.locator('#new-chat-btn').click();
      await page
        .locator('#history-list .history-item')
        .filter({ hasText: '请检查设置' })
        .first()
        .click();
    }
  }
});

test('Chat only exposes each model’s own effort and input capabilities', async ({ page }) => {
  await seedModel(page, true);
  const open = () => page.locator('#model-control-btn').click();
  const pick = async (id: string) => {
    await page.locator('[data-section="model"]').click();
    await page.locator(`#mode-control-menu [data-model="${id}"]`).click();
  };
  await open();
  const slider = page.locator('.depth-scale input');
  await expect(slider).toHaveValue('0');
  await slider.press('End');
  await pick('text-only');
  await open();
  await expect(slider).toHaveCount(0);
  await expect(page.locator('#file-input')).not.toHaveAttribute('accept', /image|video/);
  await pick('e2e-model');
  await expect(page.locator('#depth-caption')).toHaveText('Max');
});
