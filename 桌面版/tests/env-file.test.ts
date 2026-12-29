import assert from 'node:assert/strict';
import test from 'node:test';
import { parseEnvFile } from '../electron/env-file';

test('parses simple assignments, comments, blanks and quotes', () => {
  const parsed = parseEnvFile(
    [
      '# comment',
      '',
      'TAVILY_API_KEY=tvly-abc',
      'DEEPSEEK_BASE_URL="https://example.com/v1"',
      "LOG_LEVEL='debug'",
      '  PADDED = value with spaces  ',
      'BAD LINE WITHOUT EQUALS',
      '1INVALID=x',
      'EMPTY=',
    ].join('\n')
  );
  assert.deepEqual(parsed, {
    TAVILY_API_KEY: 'tvly-abc',
    DEEPSEEK_BASE_URL: 'https://example.com/v1',
    LOG_LEVEL: 'debug',
    PADDED: 'value with spaces',
    EMPTY: '',
  });
});

test('empty or malformed content yields an empty object', () => {
  assert.deepEqual(parseEnvFile(''), {});
  assert.deepEqual(parseEnvFile('not an env file at all'), {});
});
