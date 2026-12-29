import { existsSync } from 'node:fs';
import path from 'node:path';

/**
 * Resolved locations of the runtime pieces the shell needs. Pure function of
 * the caller-provided facts so unit tests can exercise dev/packaged layouts
 * without booting Electron.
 */
export interface RuntimePaths {
  desktopRoot: string;
  runtimeRoot: string;
  /** Absolute path to the bundled Node in production; bare command in dev. */
  nodeBin: string;
  serverEntry: string;
  serverCwd: string;
  dshBin: string;
  splashHtml: string;
  isPackaged: boolean;
}

export interface ResolveRuntimePathsOptions {
  isPackaged: boolean;
  /** process.resourcesPath in Electron. */
  resourcesPath: string;
  /** 桌面版/ root (dirname of the compiled lib/ directory). */
  desktopRoot: string;
  /** Dev fallback when no staged runtime exists (default: process.execPath). */
  devNodeCommand?: string;
  /** Test seam for filesystem probes. */
  fileExists?: (file: string) => boolean;
}

/** Web app directory name at the repository root. */
export const WEB_DIR_NAME = '网页版';

export function resolveRuntimePaths(options: ResolveRuntimePathsOptions): RuntimePaths {
  const { isPackaged, resourcesPath, desktopRoot } = options;
  const fileExists = options.fileExists ?? existsSync;
  const splashHtml = path.join(desktopRoot, 'assets', 'splash.html');

  if (isPackaged) {
    const runtimeRoot = path.join(resourcesPath, 'runtime');
    return {
      desktopRoot,
      runtimeRoot,
      nodeBin: path.join(runtimeRoot, 'node', 'bin', 'node'),
      serverEntry: path.join(runtimeRoot, 'server', 'dist', 'server.js'),
      serverCwd: path.join(runtimeRoot, 'server'),
      dshBin: path.join(runtimeRoot, 'dsh', 'apps', 'cli', 'lib', 'bin.js'),
      splashHtml,
      isPackaged: true,
    };
  }

  const webRoot = path.resolve(desktopRoot, '..', WEB_DIR_NAME);
  const stagedNode = path.join(desktopRoot, '.runtime', 'node', 'bin', 'node');
  return {
    desktopRoot,
    runtimeRoot: path.join(desktopRoot, '.runtime'),
    nodeBin: fileExists(stagedNode) ? stagedNode : options.devNodeCommand || 'node',
    serverEntry: path.join(webRoot, 'dist', 'server.js'),
    serverCwd: webRoot,
    dshBin: path.join(webRoot, 'dsh', 'apps', 'cli', 'lib', 'bin.js'),
    splashHtml,
    isPackaged: false,
  };
}
