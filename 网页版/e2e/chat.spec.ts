import { expect, test } from '@playwright/test';
import { seedModel, send, sse, stubChat } from './fixtures';

test('a turn streams into the assistant bubble and finishes', async ({ page }) => {
  await stubChat(
    page,
    sse('delta', { token: '你好' }) +
      sse('delta', { token: '，世界' }) +
      sse('done', { fullResponse: '你好，世界' })
  );
  await seedModel(page);
  await send(page, '打个招呼');

  await expect(page.locator('#messages .message-user').last()).toContainText('打个招呼');
  await expect(page.locator('#messages .message-assistant').last()).toContainText('你好，世界');
});

test('an upstream failure shows the reason and leaves retry wired', async ({ page }) => {
  // Retrying a turn that already has a reply behind it asks before dropping
  // that reply; the user's intent here is to accept.
  page.on('dialog', (dialog) => void dialog.accept());
  let calls = 0;
  await page.route('**/api/chat', (route) => {
    calls += 1;
    return route.fulfill({
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: sse('error', { message: 'e2e-upstream-failure' }) + sse('done', { error: true }),
    });
  });
  await seedModel(page);
  await send(page, '会失败的请求');

  const assistant = page.locator('#messages .message-assistant').last();
  await expect(assistant).toContainText('e2e-upstream-failure');

  // The regression this guards: the actions were rendered but their handlers
  // were bound after an early return, so retry was a visible, inert button.
  const retry = assistant.locator('.retry-btn');
  await expect(retry).toBeEnabled();
  await retry.click();
  await expect.poll(() => calls).toBe(2);
});

test('retry on an earlier reply resends that question', async ({ page }) => {
  page.on('dialog', (dialog) => void dialog.accept());
  const sent: string[] = [];
  await page.route('**/api/chat', async (route) => {
    const body = route.request().postDataJSON() as {
      messages?: { role: string; content: string }[];
    };
    const lastUser = [...(body.messages ?? [])]
      .reverse()
      .find((message) => message.role === 'user');
    const content = typeof lastUser?.content === 'string' ? lastUser.content : '';
    sent.push(content);
    const answer = `回答：${content}`;
    await route.fulfill({
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: sse('delta', { token: answer }) + sse('done', { fullResponse: answer }),
    });
  });

  await seedModel(page);
  await send(page, '第一轮问题');
  await expect(page.locator('#messages .message-assistant').first()).toContainText(
    '回答：第一轮问题'
  );
  await send(page, '第二轮问题');
  await expect(page.locator('#messages .message-assistant')).toHaveCount(2);

  await page.locator('#messages .message-assistant').first().locator('.retry-btn').click();
  await expect.poll(() => sent.at(-1)).toBe('第一轮问题');
});

test('switching conversations swaps the transcript and the URL', async ({ page }) => {
  // Echo the question back so the two transcripts are distinguishable.
  await page.route('**/api/chat', async (route) => {
    const body = route.request().postDataJSON() as {
      messages?: { role: string; content: string }[];
    };
    const lastUser = [...(body.messages ?? [])].reverse().find((m) => m.role === 'user');
    const answer = `回答：${lastUser?.content ?? ''}`;
    await route.fulfill({
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: sse('delta', { token: answer }) + sse('done', { fullResponse: answer }),
    });
  });

  await seedModel(page);
  await send(page, '第一个问题');
  await expect(page.locator('#messages')).toContainText('回答：第一个问题');

  await page.click('#new-chat-btn');
  await send(page, '第二个问题');
  await expect(page.locator('#messages')).toContainText('回答：第二个问题');

  // Back to the older conversation: its transcript, not the newest one.
  const rows = page.locator('.history-item');
  await expect(rows).toHaveCount(2);
  await rows.last().locator('.history-title').click();
  await expect(page.locator('#messages')).toContainText('回答：第一个问题');
  await expect(page).toHaveURL(/\/c\//);
});

test('the next turn keeps existing bubbles and displays search sources', async ({ page }) => {
  await page.route('**/api/title', (route) => route.fulfill({ json: { title: '聊天回归' } }));
  await stubChat(
    page,
    sse('search_progress', {
      totalResults: 1,
      results: [{ url: 'https://example.com/source', title: '搜索来源' }],
    }) +
      sse('delta', { token: '带来源的回答' }) +
      sse('done', { fullResponse: '带来源的回答' })
  );
  await seedModel(page);
  await send(page, '第一轮');
  const firstReply = page.locator('.message-assistant').first();
  await expect(firstReply).toContainText('带来源的回答');
  await expect(firstReply.locator('.process-source-links a')).toHaveAttribute(
    'href',
    'https://example.com/source'
  );
  await firstReply.evaluate((el) => el.setAttribute('data-original-bubble', 'true'));

  await send(page, '第二轮');
  await expect(page.locator('.message-assistant')).toHaveCount(2);
  await expect(page.locator('.message-assistant').last()).toContainText('带来源的回答');
  await expect(firstReply).toHaveAttribute('data-original-bubble', 'true');
});

test('sending in a 500-message conversation keeps the visible history mounted', async ({
  page,
}) => {
  const id = 'abcd-500';
  await stubChat(page, sse('done', { fullResponse: '长会话的新回答' }));
  await seedModel(page);
  await page.evaluate(async (conversationId) => {
    const storage = (
      window as Window & { HLabsStorage: { saveConversation: (record: unknown) => Promise<void> } }
    ).HLabsStorage;
    await storage.saveConversation({
      id: conversationId,
      title: '长会话回归',
      messages: Array.from({ length: 500 }, (_, index) => ({
        role: index % 2 === 0 ? 'user' : 'assistant',
        content: `消息 ${index + 1}`,
      })),
    });
  }, id);
  await page.goto(`/c/${id}`);
  const transcript = page.locator('#messages');
  await expect(transcript.locator('.message')).toHaveCount(50);
  const lastExisting = transcript.locator('.message-assistant').last();
  await lastExisting.evaluate((el) => el.setAttribute('data-retained-message', 'true'));

  await send(page, '继续聊');
  await expect(transcript).toContainText('长会话的新回答');
  await expect(transcript.locator('[data-retained-message]')).toContainText('消息 500');
  await expect(transcript.locator('.load-earlier-btn')).toBeVisible();
  await expect(transcript.locator('.message')).toHaveCount(51);

  await transcript.locator('.load-earlier-btn').click();
  await expect(transcript.locator('.message')).toHaveCount(100);
  await expect(transcript).toContainText('消息 403');
  await expect(transcript).toContainText('长会话的新回答');
});

test('history search opens by shortcut, finds text and cancels scans on close', async ({
  page,
}) => {
  await stubChat(page, sse('done', { fullResponse: '可检索的回答' }));
  await seedModel(page);
  await send(page, '架构搜索测试');
  await expect(page.locator('#messages .message-assistant').last()).toContainText('可检索的回答');
  await page.keyboard.press('Control+k');
  const field = page.locator('#search-modal-input');
  await expect(field).toBeFocused();
  await field.fill('架构搜索');
  await expect(page.locator('#search-modal-results .search-result-item').first()).toBeVisible();
  await field.press('Escape');
  await expect(field).toBeHidden();
  await page.evaluate(() => {
    const global = window as unknown as {
      HLabsStorage: {
        searchMessages: (q: string, o: { signal: AbortSignal }) => Promise<unknown[]>;
      };
    };
    global.HLabsStorage.searchMessages = async (_q, { signal }) => {
      document.body.dataset.scan = 'active';
      signal.addEventListener('abort', () => {
        document.body.dataset.scan = 'cancelled';
      });
      return [];
    };
  });
  await page.keyboard.press('Control+k');
  await field.fill('挂起扫描');
  await expect(page.locator('body')).toHaveAttribute('data-scan', 'active');
  await field.press('Escape');
  await expect(page.locator('body')).toHaveAttribute('data-scan', 'cancelled');
});
