import type { Page } from '@playwright/test';

/**
 * One SSE frame, byte-for-byte the shape `src/utils/sse.ts` writes:
 * an `event:` line, a `data:` line, a blank line. The client dispatches on the
 * event name, so stubbing a turn means composing these.
 */
export function sse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/** Answers every chat turn with the given frames, without an upstream call. */
export async function stubChat(page: Page, frames: string): Promise<void> {
  await page.route('**/api/chat', (route) =>
    route.fulfill({
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: frames,
    })
  );
}

/**
 * Give the fresh browser profile a model to talk with.
 *
 * The catalog is entirely client-side (user-configured providers only), so a
 * new profile has zero models and every send is stopped at the 「请先在设置中
 * 配置模型」 gate. The chat specs stub /api/chat, so this provider's address and
 * key are never dialled — they only have to exist for the composer to unlock.
 *
 * Seeding writes IndexedDB and reloads: `modelSettings` lives in the settings
 * store, not localStorage, and the app only reads it during init.
 */
export async function seedModel(page: Page, includeTextOnly = false): Promise<void> {
  await page.goto('/');
  await page.evaluate(async (withTextOnly) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('hlabs');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('settings', 'readwrite');
      tx.objectStore('settings').put({
        key: 'modelSettings',
        value: {
          disabledModels: [],
          ...(withTextOnly ? { sharedEffort: 'max' } : {}),
          customProviders: [
            {
              id: 'e2e-provider',
              name: 'E2E Provider',
              baseUrl: 'http://127.0.0.1:9/v1',
              apiKey: 'e2e-key',
              apiFormat: 'openai',
              models: [
                {
                  id: 'e2e-model',
                  displayName: 'E2E Model',
                  thinkingLevels: ['none', 'high', 'max'],
                  inputTypes: ['text', 'image'],
                },
                ...(withTextOnly
                  ? [
                      {
                        id: 'text-only',
                        displayName: 'Text only',
                        inputTypes: ['text'],
                        catalogChecked: true,
                      },
                    ]
                  : []),
              ],
            },
          ],
        },
        updatedAt: Date.now(),
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  }, includeTextOnly);
  await page.reload();
}

/** The composer is a contenteditable div, not an input. */
export async function send(page: Page, text: string): Promise<void> {
  const composer = page.locator('#input-content');
  await composer.click();
  await composer.fill(text);
  await page.locator('#send-btn').click();
}
