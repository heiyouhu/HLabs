/**
 * Credential redaction — the single source of truth.
 *
 * The same upstream error text leaves the process two ways: into the log
 * (utils/logger.ts) and out to the browser (utils/abort.ts). Each way used to
 * keep its own pattern list and they drifted: `api_key=QUJDREVG+/w==` was masked
 * in the log but reached the browser as `***+/w==`, while `?key=`, `password=`,
 * `proxy-authorization:` and `cookie:` leaked to the browser in full. One list
 * consumed by both directions is what makes "masked in the log" and "masked in
 * the response" the same statement.
 *
 * Two families of shapes:
 *  1. Well-known literal prefixes (sk-…, tvly-…, ghp_…) — matched anywhere.
 *  2. `name<sep>value` pairs — the name may be a suffix (apiKey2), a header name
 *     (Authorization/Cookie) or a query parameter (…?key=). The value class is
 *     `[^\s"',;&]+` so it survives values containing `+`, `/`, `=` and `.`
 *     (JWTs, base64, signed URLs) instead of stopping at the first punctuation
 *     character and leaving the tail in the output.
 *
 * The reachable trigger for the browser direction is the server-side fallback
 * key (providers/credentials.ts: a request without `baseUrl` uses the .env
 * provider key), which an upstream gateway can echo back in an error body or in
 * the request URL it rejected — Google-style `?key=AIza…` and self-hosted
 * one-api/LiteLLM gateways both do.
 */
export const SECRET_PATTERNS: RegExp[] = [
  /sk-[A-Za-z0-9_-]{8,}/g,
  /tvly-[A-Za-z0-9_-]{8,}/gi,
  /deepseek-[A-Za-z0-9_-]{8,}/gi,
  /ghp_[A-Za-z0-9]{8,}/g,
  /github_pat_[A-Za-z0-9_]{8,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /xox[bpasr]-[A-Za-z0-9-]{10,}/g,
  /glpat-[A-Za-z0-9_-]{8,}/g,
  /sk_live_[A-Za-z0-9]{8,}/g,
  // Google API keys: `AIza` + 35 chars published, 34 in the shorter form
  // gateways quote, so the tail is open-ended from the shorter one. The `AIza`
  // prefix carries the specificity — the tail length does not need to.
  /AIza[0-9A-Za-z_-]{34,}/g,
  // A bare 48-hex run is the shape of HLabs' own agent token
  // (agent-auth.ts: randomBytes(24).toString('hex')), which reaches upstream
  // proxies in headers and URLs and can come back with no label to match on.
  // The `\b` anchors keep it off longer digests: a SHA-256/SHA-384 hex digest
  // is 64/96 chars, so no 48-char window inside one can match, and a checksum
  // or git object id is never redacted.
  /\b[0-9a-fA-F]{48}\b/g,
  // Authorization / proxy-authorization with any scheme (Bearer, Basic, Token…).
  /\b(authorization|proxy-authorization)\b["']?\s*[:=]\s*["']?[A-Za-z][A-Za-z0-9._~+/-]*\s+[^\s"',;]+/gi,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  // Credential-ish names, including suffixed variants (apiKey2, accessToken).
  /\b(api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|secret|password|passwd|pwd|token|session[_-]?id|cookie|signature|sig)\w*["']?\s*[:=]\s*["']?[^\s"',;&]{6,}/gi,
  // Query parameters: ?key=… &token=… &api_key=… No minimum length here: short
  // query keys are common, and the `?`/`&` anchor is what keeps the bare `key`
  // name out of prose and log text.
  /[?&](api[_-]?key|key|token|access[_-]?token|secret|password|sig|signature)=[^\s"'&]+/gi,
  /\bx-api-key["']?\s*[:=]\s*["']?[^\s"',;]+/gi,
];

function mask(text: string, extraSecrets?: readonly string[]): string {
  let out = text;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, '***');
  }
  // Exact caller-held secrets (the request's own API key) catch shapes no
  // prefix or label pattern can recognize, such as a bare custom gateway key.
  if (extraSecrets) {
    for (const secret of extraSecrets) {
      if (!secret || !out.includes(secret)) continue;
      if (secret.length >= 4) {
        out = out.split(secret).join('***');
        continue;
      }
      // Very short keys are allowed by isApiKey (1–3 chars). Replace them only
      // as a whole token so an echoed `key abc` is masked while an unlabelled
      // short key does not mangle every word containing those letters.
      const escaped = secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      out = out.replace(new RegExp(`(^|[^A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, 'g'), '$1***');
    }
  }
  return out;
}

const SENSITIVE_FIELD =
  /^[a-z0-9_-]*(?:api[_-]?key\d*|(?:access|refresh|auth|session|id|csrf)?[_-]?token|(?:client[_-]?)?secret|password|passwd|passphrase|private[_-]?key|(?:proxy-)?authorization|cookie|set-cookie)$/i;
const MAX_REDACT_DEPTH = 8;

function redactNode(value: unknown, seen: WeakSet<object>, depth: number): unknown {
  if (typeof value === 'string') return mask(value);
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: mask(value.message),
      stack: mask(value.stack || ''),
    };
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return '[circular]';
    if (depth >= MAX_REDACT_DEPTH) return '[deep]';
    seen.add(value);
    const items = value.map((item) => redactNode(item, seen, depth + 1));
    seen.delete(value);
    return items;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    return mask(String(value));
  }
  if (seen.has(value)) return '[circular]';
  if (depth >= MAX_REDACT_DEPTH) return '[deep]';
  seen.add(value);
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = SENSITIVE_FIELD.test(key) ? '***' : redactNode(item, seen, depth + 1);
  }
  seen.delete(value);
  return out;
}

/**
 * Mask sensitive fields anywhere inside a structured value before it is
 * serialized to a log. Pattern redaction on `JSON.stringify` output misses
 * short secrets (`password: "abc"`), quoted multi-word values and PEM keys;
 * masking by field name handles all three and leaves `tokenCount`-style
 * metrics intact.
 */
export function redactStructured(value: unknown): unknown {
  return redactNode(value, new WeakSet<object>(), 0);
}

/** Log direction: mask a line about to be written. */
export function redactLogLine(line: string): string {
  return mask(line);
}

/**
 * Browser direction: mask an upstream error body and return at most `max` chars.
 * Masking runs BEFORE slicing: cutting first can leave a partial key whose
 * fragment is shorter than the pattern's minimum length, leaking the head of a
 * secret that used to be masked in full.
 */
export function sanitizeErrorMessage(
  raw: string,
  max = 500,
  extraSecrets?: string | readonly string[]
): string {
  const list = typeof extraSecrets === 'string' ? [extraSecrets] : extraSecrets;
  return mask(raw, list).slice(0, max);
}
