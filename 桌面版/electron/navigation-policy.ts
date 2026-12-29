import { isServerOrigin } from './ipc';

export type NavigationAction = 'allow' | 'open-external' | 'block';

const ALLOWED_EXTERNAL_PROTOCOLS = new Set(['http:', 'https:']);
const ALLOWED_PERMISSIONS = new Set(['clipboard-read', 'clipboard-sanitized-write', 'fullscreen']);

export function externalHttpUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    return ALLOWED_EXTERNAL_PROTOCOLS.has(parsed.protocol) ? parsed.toString() : null;
  } catch {
    return null;
  }
}

export function classifyNavigation(rawUrl: string, serverBaseUrl: string): NavigationAction {
  if (isServerOrigin(rawUrl, serverBaseUrl)) return 'allow';
  return externalHttpUrl(rawUrl) ? 'open-external' : 'block';
}

export function isPermissionAllowed(
  permission: string,
  contentsUrl: string,
  serverBaseUrl: string
): boolean {
  return ALLOWED_PERMISSIONS.has(permission) && isServerOrigin(contentsUrl, serverBaseUrl);
}

export class WindowRecoveryBudget {
  private attempts: number[] = [];

  constructor(
    private readonly maxAttempts = 3,
    private readonly windowMs = 60_000,
    private readonly now: () => number = Date.now
  ) {}

  allow(): boolean {
    const cutoff = this.now() - this.windowMs;
    this.attempts = this.attempts.filter((at) => at >= cutoff);
    if (this.attempts.length >= this.maxAttempts) return false;
    this.attempts.push(this.now());
    return true;
  }
}
