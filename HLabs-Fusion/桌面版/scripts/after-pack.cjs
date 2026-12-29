const { execFileSync } = require('node:child_process');
const path = require('node:path');

/** Environment that means "also notarize" (needs a valid Developer ID first). */
function hasNotarizationCredentials() {
  return Boolean(
    (process.env.APPLE_ID && process.env.APPLE_APP_SPECIFIC_PASSWORD) ||
    (process.env.APPLE_API_KEY && process.env.APPLE_API_KEY_ID)
  );
}

/**
 * Names of the code-signing identities this machine can actually sign with, or
 * null when the probe could not run.
 *
 * `security find-identity -v -p codesigning` lists only VALID identities, which
 * is the same pool electron-builder searches when `mac.identity` names one.
 * Without this check the hook announced "Developer ID signing enabled" for a
 * CSC_NAME that matches nothing: electron-builder then logs "Identity name is
 * specified, but no valid identity with this name in the keychain", skips
 * signing, and the build produces a bundle that cannot launch.
 */
function keychainIdentityNames() {
  try {
    const out = execFileSync('security', ['find-identity', '-v', '-p', 'codesigning'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const names = [];
    for (const line of out.split('\n')) {
      const match = /^\s*\d+\)\s+[0-9A-F]{40}\s+"(.+)"\s*$/.exec(line);
      if (match) names.push(match[1]);
    }
    return names;
  } catch {
    return null;
  }
}

/**
 * Fail on dangling symlinks before codesign gets a chance to misreport them.
 *
 * A single broken link anywhere in the bundle makes `codesign --verify --strict`
 * fail with the notoriously misleading "No such file or directory" — while the
 * non-strict check still returns 0. That combination is exactly how a broken
 * link in the vendored harness (an unanchored `--exclude 'python'` in
 * 网页版/scripts/vendor-dsh.sh) survived five rounds of local checks; it only
 * surfaces when notarization or spctl runs. Name the real cause here.
 */
function assertNoDanglingSymlinks(appPath) {
  let out = '';
  try {
    out = execFileSync(
      'find',
      [appPath, '-type', 'l', '!', '-exec', 'test', '-e', '{}', ';', '-print'],
      { encoding: 'utf8' }
    );
  } catch {
    return; // `find` unavailable/failed — the strict codesign check below still guards us.
  }
  const broken = out.split('\n').filter(Boolean);
  if (broken.length > 0) {
    throw new Error(
      `[after-pack] ${broken.length} dangling symlink(s) inside the bundle. ` +
        'codesign --verify --strict reports these as "No such file or directory", ' +
        'and notarization/spctl will fail. Fix the rsync --exclude list in ' +
        '网页版/scripts/vendor-dsh.sh so the vendored tree has no broken links.\n  ' +
        broken.slice(0, 10).join('\n  ')
    );
  }
}

/**
 * `--strict` is the check notarization and spctl depend on; plain
 * `codesign --verify` is not a substitute (it tolerates broken links).
 */
function verifySignatureStrict(appPath) {
  execFileSync('codesign', ['--verify', '--deep', '--strict', '--verbose=2', appPath], {
    stdio: 'inherit',
  });
}

/**
 * What electron-builder is going to do about signing, read from the effective
 * config it is running with.
 *
 * `platformSpecificBuildOptions.identity` is the MERGED value, so the
 * `-c.mac.identity=…` override of `npm run dist:signed` is visible here: this is
 * the real decision, not a guess from the environment. Four shapes matter:
 *
 *   `null`      → electron-builder skips signing entirely (`electron-builder.yml`
 *                 ships this, so an unsigned build stays launchable through the
 *                 ad-hoc pass below)
 *   `undefined` → electron-builder searches the keychain itself
 *   `"-"`       → electron-builder signs ad-hoc itself
 *   a name      → electron-builder signs with that identity
 *
 * Returns `{ builderSigns, developerId, detail }`, or `{ fatal }` when the
 * configuration cannot produce the signature that was asked for. `developerId`
 * is what the notarization guard keys on: a Developer ID is the only signature
 * Apple's notary service accepts.
 */
function planSigning(context) {
  const config = (context.packager && context.packager.platformSpecificBuildOptions) || {};
  const identity = config.identity;

  if (identity === '-') {
    return {
      builderSigns: true,
      developerId: false,
      detail: 'mac.identity "-": electron-builder signs ad-hoc itself',
    };
  }

  if (typeof identity === 'string' && identity !== '') {
    // CSC_LINK carries the certificate file and electron-builder imports it into
    // a temporary keychain later, so the keychain probe cannot see it and must
    // not be used to judge that build.
    const names = process.env.CSC_LINK ? null : keychainIdentityNames();
    if (names && !names.some((name) => name.includes(identity))) {
      return {
        fatal:
          `mac.identity "${identity}" matches no valid identity in the keychain ` +
          `(security find-identity -v -p codesigning: ${
            names.length > 0 ? names.join(', ') : 'none'
          }). electron-builder would log a warning, skip signing and ship an ` +
          'unsigned bundle, so the build stops here.',
      };
    }
    return { builderSigns: true, developerId: true, detail: `mac.identity "${identity}"` };
  }

  if (identity === null) {
    // A CSC_NAME here is inert: `mac.identity: null` short-circuits signing
    // before electron-builder looks at any credential. Say so, instead of
    // printing "Developer ID signing enabled" for a build that has no signature.
    const ignored = process.env.CSC_LINK ? 'CSC_LINK' : process.env.CSC_NAME ? 'CSC_NAME' : '';
    return {
      builderSigns: false,
      developerId: false,
      detail: ignored
        ? `mac.identity: null overrides ${ignored} — electron-builder will not sign (use \`npm run dist:signed\` for a Developer ID build)`
        : 'mac.identity: null — electron-builder will not sign',
    };
  }

  const names = keychainIdentityNames();
  return {
    builderSigns: false,
    developerId: false,
    detail:
      names && names.length > 0
        ? `mac.identity is unset; electron-builder will auto-discover and sign with: ${names.join(
            ', '
          )}`
        : 'mac.identity is unset and the keychain holds no valid signing identity',
  };
}

/**
 * electron-builder hook.
 *
 * Two paths, decided by the merged `mac.identity` (see planSigning):
 *
 * 1. electron-builder signs (Developer ID via `npm run dist:signed`, or ad-hoc
 *    via `mac.identity: "-"`): this hook only reports what will happen and where
 *    to verify it. electron-builder's signing step runs AFTER afterPack for the
 *    app bundle, so anything signed here would be overwritten anyway.
 *
 * 2. electron-builder does not sign (the `identity: null` default, or an unset
 *    identity with no keychain certificate): apply a fast ad-hoc signature here
 *    — without one, an arm64 bundle will not launch at all — and verify it.
 *
 * WHY THIS HOOK DOES NOT SIGN BY ITSELF IN PATH 1: electron-builder's own
 * signing step runs after afterPack for the app bundle, so signing here would be
 * overwritten. The value this hook adds is refusing to pretend — it fails loudly
 * when a named identity does not exist (the build would otherwise ship unsigned)
 * or when notarization was requested without a Developer ID.
 *
 * VERIFICATION STATUS: path 2 is verified on this machine. Path 1 needs an Apple
 * Developer account and a Gatekeeper-enabled Mac; see docs/ACCEPTANCE.md.
 */
module.exports = async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') return;

  const appPath = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);

  // Cheap, and it catches the failure mode that makes the Developer ID path
  // unusable too — better to stop the build now than after notarization is
  // submitted and rejected. (The Developer ID signature itself is applied by
  // electron-builder after this hook, so it cannot be verified from here;
  // notarize.mjs runs the strict check before submitting.)
  assertNoDanglingSymlinks(appPath);

  const plan = planSigning(context);
  if (plan.fatal) throw new Error(`[after-pack] ${plan.fatal}`);

  // Notarizing a signature that will never exist cannot succeed. Failing here is
  // better than producing a DMG that looks shippable and is rejected on first
  // launch. Checked before the early return below so `mac.identity: "-"` (ad-hoc
  // by electron-builder) is covered too.
  if (!plan.developerId && hasNotarizationCredentials()) {
    throw new Error(
      '[after-pack] notarization credentials are set but no Developer ID signature will be ' +
        `applied (${plan.detail}). Notarization would fail; set the signing identity ` +
        '(npm run dist:signed) or unset APPLE_*.'
    );
  }

  if (plan.builderSigns) {
    console.log(`[after-pack] electron-builder signs after this hook: ${plan.detail}`);
    if (plan.developerId) {
      console.log(
        '[after-pack] hardened runtime is enabled (electron-builder.yml: mac.hardenedRuntime: true).'
      );
      console.log(
        `[after-pack] verify: codesign -dv --verbose=4 ${appPath}  →  Authority=Developer ID Application… and flags=0x10000(runtime)`
      );
      console.log(
        hasNotarizationCredentials()
          ? '[after-pack] notarization credentials detected — run `npm run notarize` after packaging, then `xcrun stapler validate`.'
          : '[after-pack] NOTE: no APPLE_ID/APPLE_API_KEY present, so the build will NOT be notarized and a quarantined download will still be blocked by Gatekeeper.'
      );
    }
    return;
  }

  // Renamed helpers and stripped _CodeSignature resources need a fresh seal.
  const fs = require('node:fs');
  const frameworks = path.join(appPath, 'Contents', 'Frameworks');
  if (fs.existsSync(frameworks)) {
    for (const file of fs.readdirSync(frameworks).filter((f) => /\.(framework|app)$/.test(f))) {
      execFileSync('codesign', ['--force', '--sign', '-', path.join(frameworks, file)]);
    }
  }
  console.log(`[after-pack] ${plan.detail} → ad-hoc signing ${appPath}`);
  execFileSync(
    'codesign',
    ['--force', '--sign', '-', '--identifier', context.packager.appInfo.id, appPath],
    { stdio: 'inherit' }
  );

  // Verify what we just produced. Without this the ad-hoc path had no signature
  // check at all, so a bundle that cannot be notarized later still looked fine.
  verifySignatureStrict(appPath);
  console.log('[after-pack] codesign --verify --strict passed');
};

// Exposed for the unit tests: the decision table is the part worth pinning, and
// it cannot be reached through the hook alone without a real keychain identity.
module.exports.planSigning = planSigning;
