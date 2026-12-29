import { expect, test } from '@playwright/test';

/** The sidebar dropdown is the only Chat / Code switch on every page. */
const codeEntry = '#mode-capsule [data-mode="code"]';

test('the Code entry is usable while the server enables it', async ({ page }) => {
  await page.goto('/');
  await page.locator('#workspace-switch').click();
  const entry = page.locator(codeEntry);
  await expect(entry).toBeVisible();
  await expect(entry).not.toHaveClass(/is-disabled/);
});

test('a server that disables Code mode greys the entry and blocks the jump', async ({ page }) => {
  // The entry reads the flag from /api/health; stubbing it is how the disabled
  // deployment is reproduced without a second server.
  await page.route('**/api/health', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, codeModeEnabled: false }),
    })
  );

  await page.goto('/');
  await page.locator('#workspace-switch').click();
  const entry = page.locator(codeEntry);
  await expect(entry).toHaveClass(/is-disabled/);

  // Navigating anyway used to land on a page that reloads itself every 1.5s
  // with no way back. The entry is genuinely `disabled` now, so a normal click
  // never reaches the handler — force it to prove the guard itself holds.
  await entry.click({ force: true });
  await expect(page).not.toHaveURL(/\/harness/);
});
