// Isolated browser -> server -> `open --jarvis-listen` check for the single
// Jarvis icon. Runs on a synthetic repo copy and a temporary HOME so it never
// launches the real HLabs.app or touches real user data.
const { chromium } = require('../../../网页版/node_modules/playwright');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');

const root = path.resolve(__dirname, '../..');
const web = path.join(root, '../网页版');
const test = fs.mkdtempSync(path.join(__dirname, 'icon-'));
const home = path.join(test, 'home');
const repo = path.join(test, 'repo');
const webRepo = path.join(repo, '网页版');
const appDir = path.join(repo, '桌面版/release/mac-arm64/HLabs.app');
const marker = path.join(test, 'opened-args.txt');

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, n = 100) {
  for (let i = 0; i < n; i++) {
    if (await fn()) return;
    await delay(150);
  }
  throw Error('timeout ' + String(fn).slice(0, 120));
}

let server;
let browser;
(async () => {
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(webRepo, { recursive: true });
  for (const dir of ['dist', 'public']) {
    fs.cpSync(path.join(web, dir), path.join(webRepo, dir), { recursive: true });
  }
  fs.copyFileSync(path.join(web, 'package.json'), path.join(webRepo, 'package.json'));
  fs.symlinkSync(path.join(web, 'node_modules'), path.join(webRepo, 'node_modules'), 'dir');

  // The web route resolves `<repo>/桌面版/release/mac-arm64/HLabs.app` and
  // requires the bundled assistant executable to exist. Replace both with
  // harmless fixtures: the outer executable only records the argv it receives.
  const mac = path.join(appDir, 'Contents/MacOS');
  fs.mkdirSync(mac, { recursive: true });
  const exe = path.join(mac, 'HLabs');
  fs.writeFileSync(exe, '#!/bin/sh\nprintf "%s\\n" "$@" > ' + JSON.stringify(marker) + '\n');
  fs.chmodSync(exe, 0o755);
  fs.writeFileSync(
    path.join(appDir, 'Contents/Info.plist'),
    [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0"><dict>',
      '<key>CFBundleExecutable</key><string>HLabs</string>',
      '<key>CFBundleIdentifier</key><string>com.hlabs.fake.icon.qa</string>',
      '<key>CFBundleName</key><string>HLabs</string>',
      '<key>CFBundlePackageType</key><string>APPL</string>',
      '<key>CFBundleVersion</key><string>1</string>',
      '<key>LSUIElement</key><true/>',
      '</dict></plist>',
    ].join('\n')
  );
  const assistant = path.join(
    appDir,
    'Contents/Resources/assistant/Jarvis.app/Contents/MacOS/Jarvis'
  );
  fs.mkdirSync(path.dirname(assistant), { recursive: true });
  fs.writeFileSync(assistant, '#!/bin/sh\n');
  fs.chmodSync(assistant, 0o755);

  const port = await freePort();
  server = spawn(process.execPath, ['dist/server.js'], {
    cwd: webRepo,
    env: {
      ...process.env,
      HOME: home,
      HOST: '127.0.0.1',
      PORT: String(port),
      HLABS_DSH_DISABLED: '1',
      HLABS_DSH_NO_INHERIT: '1',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  server.stderr.on('data', (b) => (stderr += String(b)));
  await until(async () => {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      return r.ok;
    } catch {
      return false;
    }
  }, 120).catch(() => {
    throw Error('server did not start: ' + stderr.slice(0, 500));
  });

  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 840 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`http://127.0.0.1:${port}/`);
  await page.waitForSelector('#jarvis', { state: 'visible', timeout: 8000 });
  assert.equal(await page.locator('[data-desktop="voice"]').count(), 1);
  assert.equal(await page.locator('#desktop-tasks,#local-mic,#local-voice,#skydive').count(), 0);
  assert.deepEqual(errors, []);

  const [response] = await Promise.all([
    page.waitForResponse(
      (r) => r.request().method() === 'POST' && r.url().endsWith('/api/sync/jarvis')
    ),
    page.locator('#jarvis').click(),
  ]);
  assert.equal(response.status(), 202);
  await until(() => fs.existsSync(marker));
  const args = fs.readFileSync(marker, 'utf8');
  console.log('icon click ->', response.status(), JSON.stringify(args.trim().split('\n')));
  assert.ok(args.split('\n').includes('--jarvis-listen'));
  assert.equal(await page.locator('.sidebar-version').evaluate((el) => getComputedStyle(el).display), 'none');
  console.log('pass: one Jarvis icon in the web sidebar, click launches voice-only mode');
})()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await browser?.close();
    server?.kill();
    fs.rmSync(test, { recursive: true, force: true });
  });
