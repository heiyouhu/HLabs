'use strict';
function clean(text) {
  return String(text)
    .replace(
      /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/gi,
      '[已隐藏私钥]'
    )
    .replace(
      /\b(?:sk-[a-z0-9_-]{12,}|gh[pousr]_[a-z0-9_]{12,}|github_pat_[\w-]+|AKIA[A-Z0-9]{16}|xox[baprs]-[\w-]{10,})/gi,
      '[已隐藏密钥]'
    )
    .replace(/(\b(?:authorization|cookie|set-cookie)\s*:\s*)[^\r\n]+/gi, '$1[已隐藏]')
    .replace(
      /((?:password|passwd|secret|token|api[_-]?key|access[_-]?key|密码|密钥)["']?\s*[:=]\s*["']?)(?:bearer\s+)?[^\s,"';&]+/gi,
      '$1[已隐藏]'
    )
    .replace(/(bearer\s+)[a-z0-9._~+\/-]{6,}/gi, '$1[已隐藏]');
}
function sanitize(obj) {
  if (typeof obj === 'string') return clean(obj);
  if (Array.isArray(obj)) return obj.map(sanitize);
  if (obj && typeof obj === 'object') {
    if (['image', 'file'].includes(obj.type)) throw new Error('请单独授权附件');
    return Object.fromEntries(
      Object.entries(obj).map(([k, v]) => [
        k,
        /^(password|secret|token|api[_-]?key|authorization)$/i.test(k) ? '[已隐藏]' : sanitize(v),
      ])
    );
  }
  return obj;
}
module.exports = { clean, sanitize };
