import assert from 'node:assert/strict';
import test from 'node:test';
import { catalogOf } from '../scripts/shared-models.mjs';

function settings() {
  return {
    selected: 'second',
    value: {
      disabledModels: ['hidden'],
      customProviders: [
        {
          id: 'local',
          baseUrl: 'https://example.org/v1/chat/completions',
          apiKey: 'test-only-reference',
          models: [
            { id: 'first', thinking: false },
            {
              id: 'second',
              thinkingLevels: ['medium', 'max'],
              contextLength: '128k',
              inputTypes: ['image'],
            },
            { id: 'hidden' },
          ],
        },
      ],
    },
  };
}

test('Harness uses the enabled Chat models and never publishes the provider key', () => {
  const data = settings();
  const catalog = catalogOf(data);
  const provider = catalog.providers['hlabs-chat-local'];
  assert.deepEqual(
    provider.models.map((m) => m.id),
    ['first', 'second']
  );
  assert.equal(provider.baseURL, 'https://example.org/v1');
  assert.equal(provider.models[1].contextWindow, 128000);
  assert.deepEqual(provider.models[1].input, ['text', 'image']);
  assert.equal(JSON.stringify(catalog).includes('test-only-reference'), false);
  assert.deepEqual(catalog.selected, {
    provider: 'hlabs-chat-local',
    model: 'second',
    reasoningEffort: 'max',
  });
  data.value.disabledModels.push('second');
  assert.deepEqual(catalogOf(data).selected, { provider: 'hlabs-chat-local', model: 'first' });
});

test('Shared effort respects the current model limits and supports disabling thinking', () => {
  const data = settings();
  for (const [effort, expected] of [
    ['medium', 'medium'],
    ['none', 'off'],
    ['unknown', 'max'],
  ]) {
    data.value.sharedEffort = effort;
    assert.equal(catalogOf(data).selected.reasoningEffort, expected);
  }
});
