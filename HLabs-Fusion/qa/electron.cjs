const { _electron } = require("../../网页版/node_modules/playwright");
const path = require("path"),
  fs = require("fs"),
  assert = require("node:assert/strict");
const user = fs.mkdtempSync(path.resolve(__dirname, "app-test-"));
const home = path.join(user, "dsh-home");
fs.mkdirSync(home, { mode: 0o700 });
fs.mkdirSync(path.join(user, "workspace"));
fs.writeFileSync(
  path.join(home, "settings.yaml"),
  `ui-theme:
  preference: light
locale:
  preference: zh
llm-pi-ai:
  providers:
    fusion-test:
      apiKeyEnv: FUSION_TEST_API_KEY
      api: openai-completions
      baseURL: http://127.0.0.1:39632/v1
      models:
        - id: fusion-fixture
          name: Fixture
          contextWindow: 64000
          maxTokens: 4096
agent-default-model:
  provider: fusion-test
  model: fusion-fixture
`,
  { mode: 0o600 },
);
fs.writeFileSync(
  path.join(home, ".credentials.yaml"),
  "version: 1\nrefs:\n  FUSION_TEST_API_KEY: localhost-test-only\n",
  { mode: 0o600 },
);
fs.writeFileSync(
  path.join(user, "server-port.json"),
  JSON.stringify({ serverPort: 39639 }),
);
const pack = process.argv[2] === "pack";
const appPath = process.argv[3] || require("../../scripts/open.mjs").executablePath;
(async () => {
  const app = await _electron.launch({
    executablePath: appPath,
    args: ["--user-data-dir=" + user],
    env: { ...process.env, HLABS_QA: "1", HLABS_DSH_NO_INHERIT: "1" },
    timeout: 35000,
  });
  try {
    console.log(
      "app",
      await app.evaluate(({ app }) => app.getPath("userData")),
    );
    app.on("window", (p) =>
      p.on("pageerror", (e) => console.log("page error", e.message)),
    );
    const until = async (fn, n = 90) => {
      for (let i = 0; i < n; i++) {
        let r = await fn();
        if (r) return r;
        await new Promise((r) => setTimeout(r, 300));
      }
      throw Error("timeout " + String(fn).slice(0, 130));
    };
    const main = await until(() =>
      app.windows().find((p) => /^http/.test(p.url())),
    );
    console.log("main", main.url());
    await main.waitForSelector(".welcome h1");
    const shot = async (name) => {
      await main.waitForTimeout(550);
      await main.screenshot({
        path: path.join(__dirname, name + ".png"),
        scale: "css",
      });
    };
    await shot("start");
    if (await main.locator(".setup-connect-btn").isVisible()) {
      await main.route("**/api/providers/test", (r) =>
        r.fulfill({ json: { success: true } }),
      );
      await main.locator(".setup-connect-btn").click();
      await main.locator('[data-setup-provider="deepseek"]').click();
      await main.locator("#setup-api-key").fill("isolated-testing");
      await main.locator('[data-setup-action="connect"]').click();
    }
    await main.locator("#input-content").waitFor({ timeout: 6000 });
    if (pack) {
      assert.equal(
        await app.evaluate(({ app }) => app.getPath("userData")),
        user,
      );
      await main.evaluate(async () => {
        const store = window.HLabsStorage;
        const root = document.getElementById("project-select").value;
        const groups = [
          ["HLabs", ["融合桌面助手与任务中心", "检查代码改动和测试结果"]],
          ["界面设计", ["优化 Mac 侧边栏", "知识库布局"]],
          ["本地模型", ["运行语音识别", "分析屏幕报错"]],
          ["", ["整理本周进展", "编写项目说明", "比较两种实现方案"]],
        ];
        for (const [index, [name, titles]] of groups.entries()) {
          const projectId = name
            ? (
                await store.saveProject({
                  id: "qa-project-" + index,
                  name,
                  instructions: "",
                  kbDocIds: [],
                })
              ).id
            : root;
          for (const [i, title] of titles.entries())
            await store.saveConversation({
              id: "sample-" + index + "-" + i,
              title,
              projectId,
              createdAt: Date.now() - 100000 * i,
              updatedAt: Date.now() - 100000 * i,
              messages: [{ role: "user", content: title }],
            });
        }
      });
      await main.reload();
      await main
        .locator("#other-projects [data-conversation-id]")
        .first()
        .waitFor({ state:"attached", timeout: 4500 });
    }
    await shot("desktop");
    if (!pack) {
      await main.evaluate(
        () => (document.documentElement.dataset.theme = "dark"),
      );
      await shot("dark");
      await main.evaluate(
        () => (document.documentElement.dataset.theme = "light"),
      );
      await app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()
          .find((w) => w.webContents.getURL().startsWith("http"))
          .setSize(900, 625),
      );
      await shot("small");
      await app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()
          .find((w) => w.webContents.getURL().startsWith("http"))
          .setSize(1280, 840),
      );
      await main.locator("#kb-trigger").click();
      await shot("library");
      await main.locator("#new-chat-btn").click();
      await main.locator("#workspace-switch").click();
      await main.locator("#mode-capsule [data-mode=code]").click();
      await main.waitForTimeout(2200);
      await shot("code");
      console.log(
        "view bounds",
        await main.evaluate(() =>
          Array.from(document.querySelectorAll("body,#root,#root > *")).map(
            (el) => [
              el.tagName,
              el.id,
              el.getBoundingClientRect().y,
              el.getBoundingClientRect().bottom,
            ],
          ),
        ),
      );
      if (await main.locator("#hlabs-harness-exit").count())
        throw Error("Unexpected floating chat shortcut");
      await main.locator("#workspace-switch").click({ timeout: 3500 });
      await main.locator("#workspace-options button").first().click();
      await main.waitForTimeout(800);
    }
    await main.locator("#input-content").fill("测试输入");
    await main.locator("#send-btn").waitFor({ timeout: 3500 });
    await shot("typed");
    await main.locator("#input-content").fill("");
    await main.locator("#sidebar-toggle").click({ timeout: 3000 });
    await shot("collapsed");
    await main.locator("#nav-toggle").click({ timeout: 3000 });
    await main.waitForTimeout(360);
    const openTasks=()=>app.evaluate(({Menu})=>{
      const entry=Menu.getApplicationMenu().items.flatMap(item=>item.submenu?.items||[]).find(item=>item.label==="任务中心")
      entry.click()
    })
    assert.equal(await main.locator('#jarvis:visible').count(),1)
    await openTasks()
    const panel = await until(() =>
      app.windows().find((p) => p.url().includes("center.html")),
    );
    await panel.waitForSelector("#native");
    await panel.waitForTimeout(5000);
    console.log(
      "center",
      (await panel.locator("body").innerText()).slice(0, 250),
    );
    const status = await panel.evaluate(
      async () => (await window.assistant.act("snapshot")).state.status,
    );
    console.log(status);
    await panel.screenshot({ path: path.join(__dirname, "center.png") });
    assert(status.native);
    if (pack)
      await until(async () => {
        const r = await fetch(main.url() + "harness/", { redirect: "manual" });
        console.log("Harness", r.status);
        return r.status === 303;
      }, 85);
    await panel.evaluate(() => window.assistant.act("clear"));
    await main.close();
    await app.evaluate(({ dialog }) => {
      dialog.showOpenDialog = async () => ({
        canceled: false,
        filePaths: [
          process.argv
            .find((x) => x.startsWith("--user-data-dir="))
            .split("=")[1] + "/workspace",
        ],
      });
      dialog.showMessageBox = async () => ({ response: 1 });
    });
    await panel.locator("#add").click();
    await panel.waitForFunction(() => document.getElementById("project").value);
    console.log("project selected");
    if (pack) {
      const target = path.join(user, "workspace");
      const note = path.join(target, "note.txt");
      const step = async (text, expected = "已完成", decision) => {
        const tasks = async () =>
          await panel.evaluate(
            async () => (await window.assistant.act("snapshot")).state.tasks,
          );
        const old = (await tasks())[0]?.id;
        await panel.locator("#input").fill(text);
        await panel.locator("#submit").click();
        await until(async () => {
          const task = (await tasks())[0];
          return task && task.id !== old;
        });
        if (decision) {
          if (decision === "cancel")
            await until(async () => (await tasks())[0]?.state === "执行中");
          const label = decision === "cancel" ? "停止任务" : decision;
          await panel
            .getByRole("button", { name: label, exact: true })
            .first()
            .click({ timeout: 12000 });
        }
        const task = await until(async () => {
          const t = (await tasks())[0];
          return t.done ? t : false;
        }, 150);
        console.log(
          "task",
          task.state,
          task.log.map((x) => x.slice(0, 105)),
        );
        assert.equal(task.state, expected);
        return task;
      };
      if (fs.existsSync(note)) fs.renameSync(note, note + "." + Date.now());
      await panel
        .locator("#input")
        .fill("TEST_WRITE password=FUSION_FAKE_SECRET");
      await panel.locator("#submit").click();
      await until(async () => {
        const state = await panel
          .locator(".tag")
          .first()
          .textContent({ timeout: 3000 });
        return ["已完成", "失败", "连接中断"].includes(state);
      });
      console.log(
        "task",
        (await panel.locator("#list").innerText()).slice(0, 450),
      );
      await panel.screenshot({ path: path.join(__dirname, "task.png") });
      assert.equal(await panel.locator(".tag").first().textContent(), "已完成");
      assert.equal(fs.readFileSync(note, "utf8"), "HLabs fixture verified");
      console.log("file verified");
      await step("TEST_ASK", "已拒绝", "拒绝");
      const approved = await step("TEST_ASK", "已完成", "允许一次");
      assert(
        approved.log.some(
          (x) =>
            x.includes("approved") &&
            !x.includes("echo") &&
            !x.includes("Error:"),
        ),
      );
      await step("SLOW_FIXTURE", "已停止", "cancel");
      const program = path.join(target, "main.js");
      fs.writeFileSync(
        program,
        'function next(value) { return count + 1 }\nif(next(5)!==6)throw Error("failed")\nconsole.log("fixture-test-passed")\n',
      );
      fs.writeFileSync(
        path.join(target, "package.json"),
        JSON.stringify({
          name: "isolated-test",
          private: true,
          scripts: { test: "node main.js" },
        }),
      );
      const run = require("node:child_process").spawnSync;
      const node = path.resolve(appPath, "../../Resources/runtime/node/bin/node");
      assert.match(
        run(node, [program], { encoding: "utf8" }).stderr,
        /ReferenceError/,
      );
      const source = path.join(__dirname, "power-final.log");
      const summary = fs.existsSync(source)
        ? fs.readFileSync(source, "utf8").match(/^summary (.*)/m)[1]
        : "排查当前工作区中 main.js 的 ReferenceError，修复根因并运行相关测试。";
      const task = await step(summary);
      assert.match(fs.readFileSync(program, "utf8"), /return value/);
      const command = task.log.findIndex((x) => x.startsWith("bash {"));
      assert(command >= 0);
      assert.match(task.log[command + 1], /fixture-test-passed/);
      assert(!task.log[command + 1].includes("Error:"));
      assert.equal(run(node, [program]).status, 0);
      await panel.locator("details").first().locator("summary").click();
      await panel.screenshot({
        path: path.join(__dirname, "fix.png"),
        scale: "css",
      });
      console.log("verified ReferenceError -> edit -> npm test");
    }
    await panel.locator("[data-op=main]").first().click();
    await until(() =>
      app.windows().find((p) => p !== main && /^http/.test(p.url())),
    );
    console.log("reopened");
    if (pack) {
      const again = app
        .windows()
        .find((p) => p !== main && /^http/.test(p.url()));
      await again.locator("#jarvis").waitFor({timeout:8000}); await openTasks()
      const tasks = await panel.evaluate(
        async () => (await window.assistant.act("snapshot")).state.tasks,
      );
      assert.equal(tasks.length, 5);
      assert.equal(tasks[0].state, "已完成");
      console.log(
        "history verified",
        tasks.map((t) => t.state),
      );
    }
  } finally {
    await app.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
