/**
 * Does the shell have to re-navigate the main window to follow the server?
 *
 * The window is pinned to the origin the server had when it started, and
 * IndexedDB is partitioned by origin — so a restart that lands on another port
 * leaves the page talking to a server that is gone: every request fails, and
 * before this rule existed the only way back was ⌘R by hand (the port notice's
 * own `location.reload()` reloaded the dead origin and produced a Chromium
 * error page instead). Kept as a pure function so the rule is testable without
 * an Electron runtime.
 */
export function needsServerNavigation(currentUrl: string, baseUrl: string): boolean {
  let target: URL;
  try {
    target = new URL(baseUrl);
  } catch {
    return false; // no usable target — leave the window alone
  }
  let current: URL;
  try {
    current = new URL(currentUrl);
  } catch {
    // Empty `getURL()`, about:blank, or a Chromium error page: the window is not
    // on the app's origin, so it has to be (re)loaded.
    return true;
  }
  return current.origin !== target.origin;
}
