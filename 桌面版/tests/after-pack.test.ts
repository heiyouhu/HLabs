import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// after-pack.cjs is plain CommonJS (electron-builder loads it directly), so it
// has to come in through `require` rather than an ESM import. This package
// compiles to CommonJS, so that is the natural mechanism here.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const afterPack = require('../scripts/after-pack.cjs') as ((
  context: AfterPackContext
) => Promise<void>) & {
  planSigning: (context: AfterPackContext) => {
    builderSigns?: boolean;
    detail?: string;
    fatal?: string;
  };
};

/**
 * `identity` mirrors the merged `mac.identity` electron-builder is running with:
 * `electron-builder.yml` ships `null` (skip signing, ad-hoc here instead), and
 * `npm run dist:signed` replaces it with `-c.mac.identity=$CSC_NAME`.
 */
interface AfterPackContext {
  electronPlatformName: string;
  appOutDir: string;
  packager: {
    appInfo: { productFilename: string; id: string };
    platformSpecificBuildOptions?: { identity?: string | null };
  };
}

/**
 * Minimal bundle shaped enough like a real one for codesign to sign it.
 *
 * `withDangling` adds the exact failure mode that made the shipped .app fail
 * `codesign --verify --strict` with "No such file or directory" while plain
 * `codesign --verify` returned 0: a symlink whose target was excluded by an
 * unanchored rsync --exclude in 网页版/scripts/vendor-dsh.sh.
 */
function makeBundle(withDangling: boolean): { root: string; app: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hlabs-afterpack-'));
  const app = path.join(root, 'Test.app');
  fs.mkdirSync(path.join(app, 'Contents', 'MacOS'), { recursive: true });
  fs.writeFileSync(path.join(app, 'Contents', 'MacOS', 'Test'), '#!/bin/sh\nexit 0\n', {
    mode: 0o755,
  });
  fs.writeFileSync(
    path.join(app, 'Contents', 'Info.plist'),
    '<?xml version="1.0"?><plist version="1.0"><dict>' +
      '<key>CFBundleIdentifier</key><string>com.test.app</string>' +
      '<key>CFBundleExecutable</key><string>Test</string>' +
      '</dict></plist>'
  );
  if (withDangling) {
    fs.symlinkSync('../../../nowhere/sdk-runtime', path.join(app, 'Contents', 'dangling-link'));
  }
  return { root, app };
}

function contextFor(root: string, identity: string | null = null): AfterPackContext {
  return {
    electronPlatformName: 'darwin',
    appOutDir: root,
    packager: {
      appInfo: { productFilename: 'Test', id: 'com.test.app' },
      platformSpecificBuildOptions: { identity },
    },
  };
}

/** `mac.identity` unset: electron-builder searches the keychain on its own. */
function contextWithoutIdentity(root: string): AfterPackContext {
  return {
    electronPlatformName: 'darwin',
    appOutDir: root,
    packager: { appInfo: { productFilename: 'Test', id: 'com.test.app' } },
  };
}

const SIGNING_ENV = [
  'CSC_LINK',
  'CSC_NAME',
  'APPLE_ID',
  'APPLE_APP_SPECIFIC_PASSWORD',
  'APPLE_API_KEY',
  'APPLE_API_KEY_ID',
];

/**
 * Run `fn` with the signing environment forced to `overrides` (and everything
 * else cleared), restoring it afterwards. These tests must not depend on what
 * the machine running them happens to have configured.
 */
async function withEnv<T>(overrides: Record<string, string>, fn: () => T | Promise<T>): Promise<T> {
  const saved = new Map(SIGNING_ENV.map((key) => [key, process.env[key]]));
  for (const key of SIGNING_ENV) delete process.env[key];
  Object.assign(process.env, overrides);
  try {
    return await fn();
  } finally {
    for (const key of SIGNING_ENV) delete process.env[key];
    for (const [key, value] of saved) if (value !== undefined) process.env[key] = value;
  }
}

/** Collect what the hook prints, so the messages themselves can be asserted. */
async function captureOutput(fn: () => void | Promise<void>): Promise<string> {
  const lines: string[] = [];
  const originalLog = console.log;
  const originalWarn = console.warn;
  console.log = (...args: unknown[]) => lines.push(args.join(' '));
  console.warn = (...args: unknown[]) => lines.push(args.join(' '));
  try {
    await fn();
  } finally {
    console.log = originalLog;
    console.warn = originalWarn;
  }
  return lines.join('\n');
}

function isSigned(app: string): boolean {
  try {
    execFileSync('codesign', ['--verify', '--strict', app], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

test('after-pack rejects a bundle containing a dangling symlink', async () => {
  const { root } = makeBundle(true);
  try {
    await assert.rejects(
      () => afterPack(contextFor(root)),
      (error: Error) => {
        // The message must name the real cause. codesign's own wording for this
        // condition ("No such file or directory") points at the wrong thing.
        assert.match(error.message, /dangling symlink/);
        assert.match(error.message, /vendor-dsh\.sh/);
        return true;
      }
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('after-pack signs a clean bundle and passes codesign --verify --strict', async () => {
  const { root, app } = makeBundle(false);
  try {
    await withEnv({}, () => afterPack(contextFor(root)));
    // Reaching here means the hook's own strict verification passed; assert it
    // independently so the test fails if that call is ever removed.
    execFileSync('codesign', ['--verify', '--strict', app], { stdio: 'pipe' });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('codesign --verify --strict is what catches a dangling symlink (plain verify is not)', async () => {
  const { root, app } = makeBundle(true);
  try {
    // Sign the broken bundle directly, bypassing the hook, to pin down why the
    // strict check exists at all: the non-strict check happily returns 0.
    execFileSync('codesign', ['--force', '--sign', '-', '--identifier', 'com.test.app', app], {
      stdio: 'pipe',
    });
    execFileSync('codesign', ['--verify', app], { stdio: 'pipe' });
    assert.throws(
      () => execFileSync('codesign', ['--verify', '--strict', app], { stdio: 'pipe' }),
      /Command failed|No such file or directory/,
      'expected --strict to reject the dangling symlink'
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('after-pack ignores non-darwin platforms', async () => {
  await assert.doesNotReject(() =>
    afterPack({
      electronPlatformName: 'linux',
      appOutDir: '/does/not/exist',
      packager: { appInfo: { productFilename: 'Test', id: 'com.test.app' } },
    })
  );
});

/**
 * Regression: the hook used to print "Developer ID signing enabled" whenever
 * CSC_LINK/CSC_NAME were set — while `mac.identity: null` in
 * electron-builder.yml made electron-builder skip signing entirely, so the
 * bundle it described did not exist.
 */
test('after-pack says why a configured CSC_NAME has no effect', async () => {
  const { root, app } = makeBundle(false);
  try {
    const output = await withEnv({ CSC_NAME: 'Developer ID Application: HLabs (TEAMID)' }, () =>
      captureOutput(() => afterPack(contextFor(root)))
    );
    assert.match(output, /overrides CSC_NAME/);
    assert.match(output, /dist:signed/);
    assert.doesNotMatch(output, /electron-builder signs after this hook/);
    assert.equal(isSigned(app), true, 'the bundle must still launch: ad-hoc signature applied');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('after-pack leaves the signature to electron-builder when it will sign', async () => {
  const { root, app } = makeBundle(false);
  try {
    const output = await withEnv({}, () => captureOutput(() => afterPack(contextFor(root, '-'))));
    assert.match(output, /electron-builder signs after this hook: mac\.identity "-"/);
    // Nothing signed it: electron-builder's own ad-hoc pass runs after this hook.
    assert.equal(isSigned(app), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/**
 * Notarization without a Developer ID cannot succeed, and the failure only shows
 * up days later at Apple. The guard has to cover `identity: "-"` too, where
 * electron-builder signs but not with anything the notary service accepts.
 */
test('after-pack refuses notarization credentials without a Developer ID', async () => {
  const { root } = makeBundle(false);
  try {
    for (const identity of [null, '-'] as const) {
      await assert.rejects(
        () =>
          withEnv({ APPLE_ID: 'dev@example.com', APPLE_APP_SPECIFIC_PASSWORD: 'secret' }, () =>
            afterPack(contextFor(root, identity))
          ),
        (error: Error) => {
          assert.match(error.message, /notarization credentials are set/);
          assert.match(error.message, /dist:signed/);
          return true;
        }
      );
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/**
 * A named identity that does not exist is the worst case of all: electron-builder
 * only warns, skips signing, and ships a bundle that cannot launch. The hook is
 * the last place that can tell the difference, so it refuses.
 */
test('after-pack refuses an identity that is not in the keychain', async () => {
  const { root } = makeBundle(false);
  try {
    await assert.rejects(
      () => withEnv({}, () => afterPack(contextFor(root, 'Developer ID Application: Nobody (0)'))),
      (error: Error) => {
        assert.match(error.message, /matches no valid identity in the keychain/);
        assert.match(error.message, /find-identity/);
        return true;
      }
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/**
 * `CSC_LINK` carries the certificate itself and electron-builder imports it into
 * a temporary keychain at signing time, so a keychain probe taken here would
 * reject every CI build that signs from a .p12. The decision table must not use
 * it in that case.
 */
test('planSigning trusts CSC_LINK instead of the keychain probe', () => {
  const context = contextFor('/tmp', 'Developer ID Application: Imported From P12 (TEAMID)');
  const saved = process.env.CSC_LINK;
  process.env.CSC_LINK = '/tmp/developer-id.p12';
  try {
    const plan = afterPack.planSigning(context);
    assert.equal(plan.builderSigns, true);
    assert.match(String(plan.detail), /mac\.identity/);
    assert.equal(plan.fatal, undefined);
  } finally {
    if (saved === undefined) delete process.env.CSC_LINK;
    else process.env.CSC_LINK = saved;
  }
});

test('planSigning reports an unset identity as electron-builder auto-discovery', () => {
  const saved = process.env.CSC_LINK;
  delete process.env.CSC_LINK;
  try {
    const plan = afterPack.planSigning(contextWithoutIdentity('/tmp'));
    assert.equal(plan.builderSigns, false, 'the hook still applies its ad-hoc safety net');
    assert.match(String(plan.detail), /auto-discover|no valid signing identity/);
  } finally {
    if (saved !== undefined) process.env.CSC_LINK = saved;
  }
});
