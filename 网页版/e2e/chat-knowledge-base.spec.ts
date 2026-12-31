import { expect, test } from '@playwright/test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { seedModel, send, sse } from './fixtures';

interface CapturedChatBody {
  retrieved?: Array<{ source?: string; content: string }>;
  personalization?: { customInstructions?: string };
  model?: string;
}

test('Chat knowledge base: pick a folder, retrieve on send, persist, and reuse', async ({
  page,
}) => {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'hlabs-chat-kb-e2e-'));
  const folder = path.join(tempRoot, 'team-docs');
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    path.join(folder, 'README.md'),
    '# Team Docs\n\nThe launch code is marigold-427.\n',
    'utf8'
  );
  const canonical = realpathSync(folder);
  try {
    await seedModel(page);
    const chatBodies: CapturedChatBody[] = [];
    await page.route('**/api/chat', async (route) => {
      chatBodies.push(route.request().postDataJSON() as CapturedChatBody);
      await route.fulfill({
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
        body:
          sse('delta', { token: '知识库回答：marigold-427' }) +
          sse('done', { fullResponse: '知识库回答：marigold-427' }),
      });
    });

    await page.locator('#chat-kb-nav').click();
    const overlay = page.locator('#chat-kb-modal-overlay');
    await expect(overlay).toBeVisible();
    await expect(overlay.getByRole('heading', { name: '知识库', exact: true })).toBeVisible();
    await overlay.getByRole('button', { name: '选择知识库地址' }).click();
    const pathInput = overlay.locator('.chat-kb-path-input');
    await pathInput.fill(canonical);
    await pathInput.press('Enter');
    await expect(overlay.locator('.chat-kb-dir-loading')).toHaveCount(0);
    await expect(pathInput).toHaveValue(canonical);
    await overlay.getByRole('button', { name: '使用此文件夹' }).click();

    await expect(overlay).toBeHidden();
    await expect(page.locator('#chat-kb-context')).toBeVisible();
    await expect(page.locator('#chat-kb-context-name')).toHaveText('team-docs');
    await expect(page.locator('#chat-kb-count')).toHaveText('1');
    // Picking a folder keeps the real Chat welcome screen until the first
    // message: same welcome layout, logo and starter prompts as a normal chat.
    await expect(page).toHaveURL(/\/$/);
    await expect(page.locator('#main-area')).toHaveClass(/welcome-layout/);
    await expect(page.locator('.welcome-head h1')).toBeVisible();
    await expect(page.locator('.starters')).toBeVisible();

    await send(page, '知识库里的 launch code 是什么？');
    await expect(page.locator('#messages .message-assistant').last()).toContainText('marigold-427');
    const boundUrl = page.url();
    expect(boundUrl).toMatch(/\/c\//);
    expect(chatBodies).toHaveLength(1);
    const requestBody = chatBodies[0];
    expect(requestBody.retrieved).toHaveLength(1);
    expect(requestBody.retrieved?.[0].source).toBe('README.md');
    expect(requestBody.retrieved?.[0].content).toContain('marigold-427');
    expect(requestBody.personalization?.customInstructions).toContain('team-docs');
    expect(requestBody.model).not.toBe('');

    // The binding and the conversation survive reload; the retrieval reruns on the next turn.
    await page.reload();
    await expect(page).toHaveURL(boundUrl);
    await expect(page.locator('#chat-kb-context')).toBeVisible();
    await expect(page.locator('#chat-kb-context-name')).toHaveText('team-docs');
    await expect(page.locator('#messages .message-assistant').last()).toContainText('marigold-427');
    await send(page, '再确认一次 launch code');
    await expect.poll(() => chatBodies.length).toBe(2);
    expect(chatBodies[1].retrieved?.[0].content).toContain('marigold-427');

    // Exit knowledge-base mode for this conversation; the opt-out persists.
    await page.locator('#chat-kb-context-clear').click();
    await expect(page.locator('#chat-kb-context')).toBeHidden();
    await page.waitForTimeout(150);
    await page.reload();
    await expect(page.locator('#chat-kb-context')).toBeHidden();

    // The saved folder remains available and opens another bound conversation.
    await page.locator('#chat-kb-nav').click();
    const listOverlay = page.locator('#chat-kb-modal-overlay');
    await expect(listOverlay.locator('.chat-kb-row')).toHaveCount(1);
    await expect(listOverlay.locator('.chat-kb-row')).toContainText('team-docs');
    await listOverlay.getByRole('button', { name: '开始对话', exact: true }).click();
    await expect(listOverlay).toBeHidden();
    await expect(page.locator('#chat-kb-context')).toBeVisible();
    await expect(page.locator('#chat-kb-context-name')).toHaveText('team-docs');
    await expect(page.locator('#main-area')).toHaveClass(/welcome-layout/);
    await expect(page.locator('.welcome-head h1')).toBeVisible();
    await expect(page.locator('.starters')).toBeVisible();
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
test('legacy empty KB conversation is migrated back to the original welcome UI', async ({
  page,
}) => {
  await seedModel(page);
  await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('hlabs');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('conversations', 'readwrite');
      tx.objectStore('conversations').put({
        id: 'legacy-kb-shell',
        title: '新对话',
        projectId: 'default-project',
        messages: [],
        knowledgeBase: { id: 'legacy-kb', name: '旧知识库', path: '/tmp/legacy-kb' },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
    await window.HLabsStorage.setSetting('activeConversationId', 'legacy-kb-shell');
    // Keep the app's own beforeunload flush on the same active id so the test
    // reproduces an existing legacy install, not a race with that flush.
    window.__appState.activeId = 'legacy-kb-shell';
  });
  await page.reload();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.locator('#main-area')).toHaveClass(/welcome-layout/);
  await expect(page.locator('.welcome-head h1')).toBeVisible();
  await expect(page.locator('.starters')).toBeVisible();
  await expect(page.locator('#chat-kb-context')).toBeVisible();
  await expect(page.locator('#chat-kb-context-name')).toHaveText('旧知识库');
  await expect
    .poll(async () =>
      page.evaluate(async () => {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const request = indexedDB.open('hlabs');
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        const row = await new Promise<unknown>((resolve, reject) => {
          const request = db
            .transaction('conversations', 'readonly')
            .objectStore('conversations')
            .get('legacy-kb-shell');
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        db.close();
        return row ?? null;
      })
    )
    .toBeNull();
});
