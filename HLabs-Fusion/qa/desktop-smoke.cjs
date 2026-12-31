// Exercise the installed build with a disposable profile. No microphone, API keys or desktop actions.
const { _electron } = require('../../网页版/node_modules/playwright');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { setTimeout: sleep } = require('node:timers/promises');
const { version, executablePath } = require('../../scripts/open.mjs');
const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'hlabs3-ui-'));
async function waitFor(check) {
  for (let i = 0; i < 150; i++) {
    const result = await check();
    if (result) return result;
    await sleep(200);
  }
  throw Error('Timed out waiting for ' + check.toString().slice(0, 100));
}
let app;
(async () => {
  const user = path.join(root, 'profile');
  fs.mkdirSync(user);
  fs.writeFileSync(path.join(user, 'server-port.json'), JSON.stringify({ serverPort: 39891 }));
  fs.writeFileSync(
    path.join(user, 'fusion-v1.json'),
    JSON.stringify({
      projects: [{ root: user, cloud: false }],
      model: null,
      tasks: [
        {
          id: 'fixture',
          done: true,
          text: '历史任务',
          root: user,
          log: [],
          state: '已结束',
          time: Date.now(),
        },
      ],
    }),
  );
  app = await _electron.launch({
    executablePath,
    args: ['--user-data-dir=' + user],
    env: {
      HOME: root,
      PATH: process.env.PATH,
      TMPDIR: os.tmpdir(),
      LANG: 'zh_CN.UTF-8',
      HLABS_QA: '1',
      HLABS_DSH_NO_INHERIT: '1',
    },
    timeout: 45000,
  });
  assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), user);
  const main = await waitFor(() =>
    app.windows().find((w) => w.url().startsWith('http://127.0.0.1:')),
  );
  const origin = new URL(main.url()).origin;
  const health = async () => (await fetch(origin + '/api/health')).json();
  assert.equal((await health()).version, version);
  assert.equal((await health()).dsh, 'idle');
  assert.equal(
    (await main.locator('.sidebar-version').first().textContent()).trim(),
    'v' + version,
  );
  await app.evaluate(({ Menu }) =>
    Menu.getApplicationMenu()
      .items.find((i) => i.label === '工作区任务')
      .submenu.items[0].click(),
  );
  const panel = await waitFor(() => app.windows().find((w) => w.url().endsWith('/center.html')));
  await panel.locator('#input').fill('保留我');
  await panel.getByText('载入草稿', { exact: true }).click();
  assert.equal(await panel.locator('#input').inputValue(), '保留我');
  await panel.locator('#input').fill('');
  await panel.locator('#alert').click();
  assert.equal(await panel.locator('#input').inputValue(), '历史任务');
  await panel.locator('[data-page="settings"]').click();
  assert.equal(await panel.locator('#input').inputValue(), '历史任务');
  assert.equal((await health()).dsh, 'idle');
  console.log('PASS version, idle chat, task center and draft protection');
})()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await app?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
