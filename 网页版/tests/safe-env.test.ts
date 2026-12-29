import assert from 'node:assert/strict';
import test from 'node:test';
import { sanitizeChildEnv } from '../src/utils/safe-env.js';

test('sanitizeChildEnv drops HLabs and secret-looking variables', () => {
  const env = sanitizeChildEnv({
    PATH: '/usr/bin',
    HOME: '/home/dev',
    HLABS_AGENT_TOKEN: 'top-secret',
    HLABS_WORKSPACE_ROOT: '/tmp/x',
    TAVILY_API_KEY: 'tvly-x',
    DEEPSEEK_API_KEY: 'sk-x',
    OPENAI_API_KEY: 'sk-y',
    VISION_API_KEY: 'sk-z',
    GITHUB_TOKEN: 'ghp_x',
    MY_APP_SECRET: 's',
    DATABASE_PASSWORD: 'p',
    SERVICE_CREDENTIAL: 'c',
    PATH_EXTRA: 'keep-me',
  });
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.HOME, '/home/dev');
  assert.equal(env.PATH_EXTRA, 'keep-me');
  for (const key of [
    'HLABS_AGENT_TOKEN',
    'HLABS_WORKSPACE_ROOT',
    'TAVILY_API_KEY',
    'DEEPSEEK_API_KEY',
    'OPENAI_API_KEY',
    'VISION_API_KEY',
    'GITHUB_TOKEN',
    'MY_APP_SECRET',
    'DATABASE_PASSWORD',
    'SERVICE_CREDENTIAL',
  ]) {
    assert.equal(env[key], undefined, `${key} must not leak to subprocesses`);
  }
});

test('sanitizeChildEnv keeps toolchain variables intact', () => {
  const env = sanitizeChildEnv({
    PATH: '/usr/bin',
    HOME: '/home/dev',
    TMPDIR: '/tmp',
    LANG: 'en_US.UTF-8',
    TERM: 'xterm-256color',
    SHELL: '/bin/zsh',
    NVM_DIR: '/home/dev/.nvm',
    CARGO_HOME: '/home/dev/.cargo',
    HTTP_PROXY: 'http://127.0.0.1:7890',
    NO_PROXY: 'localhost',
  });
  assert.equal(env.NVM_DIR, '/home/dev/.nvm');
  assert.equal(env.CARGO_HOME, '/home/dev/.cargo');
  assert.equal(env.HTTP_PROXY, 'http://127.0.0.1:7890');
  assert.equal(env.NO_PROXY, 'localhost');
});

test('sanitizeChildEnv strips userinfo from proxy URLs instead of dropping them', () => {
  const env = sanitizeChildEnv({
    HTTP_PROXY: 'http://user:pass@proxy.corp:8080',
    HTTPS_PROXY: 'http://user:pass@proxy.corp:8080',
    ALL_PROXY: 'socks5://alice:secret@socks.corp:1080',
    http_proxy: 'http://bob:pw@other.corp:3128',
    NO_PROXY: 'localhost,.internal',
  });
  // The proxy keeps working without its credentials in the child env.
  assert.equal(env.HTTP_PROXY, 'http://proxy.corp:8080');
  assert.equal(env.HTTPS_PROXY, 'http://proxy.corp:8080');
  assert.equal(env.ALL_PROXY, 'socks5://socks.corp:1080');
  assert.equal(env.http_proxy, 'http://other.corp:3128');
  assert.equal(env.NO_PROXY, 'localhost,.internal');
});

test('sanitizeChildEnv leaves proxy values it cannot parse as a URL untouched', () => {
  const env = sanitizeChildEnv({
    HTTP_PROXY: 'proxy.corp:8080',
  });
  assert.equal(env.HTTP_PROXY, 'proxy.corp:8080');
});

test('sanitizeChildEnv keeps credential-free proxy URLs and non-userinfo values', () => {
  const env = sanitizeChildEnv({
    HTTP_PROXY: 'http://proxy.corp:8080',
    HTTPS_PROXY: 'http:/@broken',
    ALL_PROXY: 'not a url at all',
  });
  assert.equal(env.HTTP_PROXY, 'http://proxy.corp:8080');
  // No `://`, but `@` is still userinfo — the credential side is dropped.
  assert.equal(env.HTTPS_PROXY, 'broken');
  assert.equal(env.ALL_PROXY, 'not a url at all');
});

test('sanitizeChildEnv skips undefined values instead of exporting empty strings', () => {
  const env = sanitizeChildEnv({ DEFINED: 'x', GONE: undefined });
  assert.equal(env.DEFINED, 'x');
  assert.equal('GONE' in env, false);
});

test('sanitizeChildEnv drops cloud credential names without keyword matches', () => {
  const env = sanitizeChildEnv({
    AWS_ACCESS_KEY_ID: 'AKIA…',
    AWS_SECRET_ACCESS_KEY: 'wJalr…',
    GOOGLE_APPLICATION_CREDENTIALS_JSON: '{}',
    SSH_PRIVATE_KEY: '-----BEGIN',
    GPG_PASSPHRASE: 'p',
    MY_ENCRYPTION_KEY: 'k',
    PATH: '/usr/bin',
  });
  for (const key of [
    'AWS_ACCESS_KEY_ID',
    'AWS_SECRET_ACCESS_KEY',
    'GOOGLE_APPLICATION_CREDENTIALS_JSON',
    'SSH_PRIVATE_KEY',
    'GPG_PASSPHRASE',
    'MY_ENCRYPTION_KEY',
  ]) {
    assert.equal(env[key], undefined, `${key} must not leak to subprocesses`);
  }
  assert.equal(env.PATH, '/usr/bin');
});

test('sanitizeChildEnv drops URL-shaped secrets and strips proxy userinfo', () => {
  const env = sanitizeChildEnv({
    PATH: '/usr/bin',
    HTTPS_PROXY: 'http://127.0.0.1:7890',
    DATABASE_URL: 's3cret-database-plain',
    MONGODB_URI: 'mongodb://appuser:s3cret-mongo@db.internal:27017/app',
    POSTGRESQL_URL: 'postgres://appuser:s3cret-pg@db.internal:5432/app',
    DATABASE_URI: 'mysql://appuser:s3cret-db@db.internal:3306/app',
    AMQP_URL: 'amqp://appuser:s3cret-amqp@mq.internal:5672',
    MYSQL_PWD: 's3cret-mysql',
    REDISCLI_AUTH: 's3cret-redis',
    SOCKS_PROXY: 'socks5://user:s3cret-socks@socks.corp:1080',
    SOCKS5_PROXY: 'socks5://user:s3cret-socks5@socks.corp:1080',
    npm_config_https_proxy: 'http://user:s3cret-npm@proxy.corp:8080',
    HTTP_PROXY: 'user:s3cret-http@proxy.corp:8080',
  });
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:7890');
  assert.equal(env.DATABASE_URL, undefined);
  assert.equal(env.MONGODB_URI, undefined);
  assert.equal(env.POSTGRESQL_URL, undefined);
  assert.equal(env.DATABASE_URI, undefined);
  assert.equal(env.AMQP_URL, undefined);
  assert.equal(env.MYSQL_PWD, undefined);
  assert.equal(env.REDISCLI_AUTH, undefined);
  assert.equal(env.SOCKS_PROXY, 'socks5://socks.corp:1080');
  assert.equal(env.SOCKS5_PROXY, 'socks5://socks.corp:1080');
  assert.equal(env.npm_config_https_proxy, 'http://proxy.corp:8080');
  assert.equal(env.HTTP_PROXY, 'proxy.corp:8080');
  const leaked = JSON.stringify(env);
  for (const secret of [
    's3cret-database-plain',
    's3cret-mongo',
    's3cret-pg',
    's3cret-db',
    's3cret-amqp',
    's3cret-mysql',
    's3cret-redis',
    's3cret-socks',
    's3cret-socks5',
    's3cret-npm',
    's3cret-http',
  ]) {
    assert.equal(leaked.includes(secret), false, `${secret} must not remain`);
  }
});

test('sanitizeChildEnv handles userinfo edge cases in proxies and credential URLs', () => {
  const env = sanitizeChildEnv({
    HTTP_PROXY: 'user@proxy.corp://8080',
    AMQP_URL: 'amqp-user:amqp-pw@mq.internal:5672',
    MONGODB_URI: 'plain-mongo-endpoint',
    CUSTOM_URL: 'custom.internal/health',
  });
  assert.equal(env.HTTP_PROXY, 'user@proxy.corp://8080');
  assert.equal(env.AMQP_URL, undefined);
  assert.equal(env.MONGODB_URI, 'plain-mongo-endpoint');
  assert.equal(env.CUSTOM_URL, 'custom.internal/health');
});
