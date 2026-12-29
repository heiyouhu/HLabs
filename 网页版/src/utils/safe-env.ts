/**
 * Environment sanitizer for untrusted subprocesses.
 *
 * Everything model-driven (npm scripts, git, the embedded harness
 * shell) inherits `process.env` by default — which carries every secret HLabs
 * itself holds: `HLABS_AGENT_TOKEN`, provider keys from `.env`, vision keys…
 * A model-driven script must not be able to read them out of its own env.
 *
 * Denylist (not allowlist) on purpose: dev toolchains legitimately depend on
 * many ambient vars (PATH, HOME, NVM_DIR, CARGO_HOME, …) and breaking those
 * would regress real workflows. Secrets follow recognizable naming
 * conventions, so pattern-matching them keeps the blast radius small.
 */

/** Variable names that look like secrets: API keys, tokens, passwords, credentials.
 * Covers cloud naming that lacks an obvious keyword, e.g. AWS_ACCESS_KEY_ID,
 * SSH_PRIVATE_KEY, *_PASSPHRASE — a model-driven subprocess must not read those.
 * `MYSQL_PWD` and `REDISCLI_AUTH` are client password slots with no shared keyword.
 * Connection strings are not enumerated here (`MONGO_URL` and friends stay matched);
 * any other `*URI` / `*URL` whose value looks like a URL is dropped below. */
const SECRET_ENV_NAME =
  /(API[_-]?KEY|_KEY\b|\bKEY\b|TOKEN|SECRET|PASSWD|PASSWORD|PASSPHRASE|(?:^|_)PASS\b|CREDENTIAL|(?:^|_)PAT\b|(?:^|_)DSN\b|SENTRY_DSN|(ACCESS|PRIVATE|PUBLIC|ENCRYPTION)[_-]?KEY|(?:DATABASE|REDIS|MONGO|POSTGRES|MYSQL)[_-]?URL|MYSQL_PWD|REDISCLI_AUTH)/i;

/** Full prefix reserved by HLabs itself (config + tokens). */
const HLABS_PREFIX = 'HLABS_';

/** `MONGODB_URI`, `POSTGRESQL_URL`, `AMQP_URL`, … — the product list is not the rule. */
const CREDENTIAL_URL_NAME = /(?:URI|URL)$/i;

/** Proxy variables whose value can embed `user:pass@` credentials.
 *  npm's `npm_config_*proxy` is matched in any case, same as the others. */
const PROXY_VAR = /^(?:(?:HTTPS?|ALL|FTP|SOCKS5?)_PROXY|NPM_CONFIG_.*PROXY)$/i;

/** `http://user:pass@proxy:8080` → `http://proxy:8080`, and `user:pass@proxy:8080`
 *  → `proxy:8080`. The proxy still works, but its credentials no longer sit in a
 *  model-driven subprocess's env. String surgery rather than a URL round-trip:
 *  WHATWG URL re-serialization would add a trailing slash to pathless values and
 *  refuses values that have no scheme. */
function stripProxyUserinfo(value: string): string {
  const at = value.lastIndexOf('@');
  if (at === -1) return value;
  const scheme = value.indexOf('://');
  // No scheme: `user:pass@host:port` still carries a password. Keep the host.
  if (scheme === -1) return value.slice(at + 1);
  // `@` sits before `://` — not userinfo. Leave the value alone.
  if (scheme + 3 > at) return value;
  return value.slice(0, scheme + 3) + value.slice(at + 1);
}

/** A `*URI` / `*URL` value that can carry a password (`://` or `@`). */
function isCredentialUrlValue(value: string): boolean {
  return value.includes('://') || value.includes('@');
}

/** Environment safe to hand to a model-driven subprocess. */
export function sanitizeChildEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (key.startsWith(HLABS_PREFIX)) continue;
    if (SECRET_ENV_NAME.test(key)) continue;
    // Drop the whole connection string. Stripping userinfo would still leave a
    // query-string password (`?password=`) and the host the subprocess can dial.
    if (CREDENTIAL_URL_NAME.test(key) && isCredentialUrlValue(value)) continue;
    clean[key] = PROXY_VAR.test(key) ? stripProxyUserinfo(value) : value;
  }
  return clean;
}
