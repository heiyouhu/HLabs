const { test } = require("node:test"),
  assert = require("node:assert/strict"),
  fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path");
const f = "../桌面版/assets/fusion/",
  { Hub, identity, match } = require(f + "hub.cjs"),
  guard = require(f + "guard.cjs"),
  { clean } = require(f + "privacy.cjs");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fusion-tests-"));
const dir = path.join(tmp, "x"),
  dir2 = path.join(tmp, "y");
for (const x of [dir, dir2]) {
  fs.mkdirSync(x);
  fs.writeFileSync(path.join(x, "main.js"), "one");
}
fs.mkdirSync(path.join(dir, "sub"));
const doc = path.join(dir, "sub", "doc");
fs.writeFileSync(doc, "hello");
const p = identity(dir),
  q = identity(dir2);
const { randomUUID } = require("node:crypto");
const id = "fusion-" + randomUUID();
const session = { id, header: { cwd: p.root } },
  agent = { id, session };
const home = path.join(tmp, "dsh");
process.env.DSH_HOME = home;
const hub = new Hub(tmp, home, { refresh() {}, consent: async () => false });
const grant = () => fs.writeFileSync(hub.grantFile(session), JSON.stringify(p));
test("exact authorized project only", () => {
  assert.equal(match([p, q], path.join(dir2, "main.js")), q);
  assert.equal(match([p, q], ""), undefined);
  assert.equal(match([p, identity(path.dirname(doc))], doc), undefined);
});
test("reject before model connection", async () => {
  hub.add(dir);
  assert.equal(await hub.submit("test", p.root), false);
  assert.equal(hub.active.size, 0);
  assert(!fs.existsSync(hub.grantFile(session)));
});
test("grant revoked or mismatched before each call", () => {
  assert.throws(() => guard.prepare(session, []));
  grant();
  assert.deepEqual(guard.prepare(session, []), []);
  assert.throws(() =>
    guard.prepare({ ...session, header: { cwd: q.root } }, []),
  );
  fs.unlinkSync(hub.grantFile(session));
  assert.throws(() => guard.prepare(session, []));
});
test("tool result redaction and attachment containment", () => {
  grant();
  const output = JSON.stringify(
    guard.prepare(session, [
      {
        role: "user",
        content: [
          {
            type: "tool-result",
            content: [{ type: "text", text: "API_KEY=FUSION_FAKE_SECRET" }],
          },
        ],
      },
    ]),
  );
  assert(!output.includes("FUSION_FAKE_SECRET"));
  assert(
    !clean("Authorization: Bearer FUSION_FAKE_SECRET").includes(
      "FUSION_FAKE_SECRET",
    ),
  );
  assert.throws(() => guard.prepare(session, [{ type: "image", data: "abc" }]));
});
test("disallow paths outside workspace, secrets and background commands", async () => {
  grant();
  fs.symlinkSync(q.root, path.join(p.root, "outside"));
  for (const file_path of [
    "../y/main.js",
    "outside/main.js",
    ".env.local",
    "/tmp/keys.pem",
  ])
    await assert.rejects(
      guard.check({}, agent, [{ name: "read", arguments: { file_path } }]),
    );
  await assert.rejects(
    guard.check({}, agent, [
      {
        name: "bash",
        arguments: { command: "npm test", run_in_background: true },
      },
    ]),
  );
});
test("risk confirmation is single use", async () => {
  let count = 0;
  const ctx = {
    get: () => ({
      request: async () => (++count === 1 ? "allowed-once" : "rejected"),
    }),
  };
  const call = [{ name: "bash", arguments: { command: "echo fixture" } }];
  await guard.check(ctx, agent, call);
  await assert.rejects(guard.check(ctx, agent, call));
  assert.equal(count, 2);
});
test("reopen history without resubmitting", () => {
  hub.addTask({ id, text: "test", state: "执行中", done: false });
  const next = new Hub(tmp, home, { refresh() {} });
  assert.equal(next.data.tasks[0].state, "上次中断");
  assert(!fs.existsSync(hub.grantFile(session)));
});
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test("a completed turn cannot conceal a failed tool", () => {
  const Harness = require(f + "harness.cjs");
  const messages = [];
  const run = new Harness("http://127.0.0.1", { id }, (...a) =>
    messages.push(a),
  );
  run.event({
    seq: 1,
    type: "tool/result",
    data: {
      message: {
        content: [{ content: [{ text: "Error: invalid arguments" }] }],
      },
    },
  });
  run.event({
    seq: 2,
    type: "assistant/message",
    data: { message: { content: [{ type: "text", text: "已完成" }] } },
  });
  run.event({
    seq: 3,
    type: "turn/end",
    data: { reason: { kind: "completed" } },
  });
  assert.equal(messages.at(-1)[0], "需核对");
});
test("sensitive symlinks, elevated tools and bulk changes never run unattended", async () => {
  grant();
  fs.writeFileSync(path.join(p.root, ".env"), "fixture");
  fs.symlinkSync(path.join(p.root, ".env"), path.join(p.root, "config"));
  for (const [name, args] of [
    ["read", { file_path: "config" }],
    ["edit", { file_path: "main.js", replace_all: true, new_string: "one" }],
    ["bash", { command: "npm test", sandbox_permissions: "require_escalated" }],
  ]) {
    await assert.rejects(
      guard.check({ get: () => null }, agent, [{ name, arguments: args }]),
    );
  }
});
