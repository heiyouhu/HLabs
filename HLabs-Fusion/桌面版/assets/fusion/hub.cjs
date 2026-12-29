'use strict';
const fs = require('node:fs'),
  path = require('node:path'),
  os = require('node:os');
const { randomUUID } = require('node:crypto');
const { clean } = require('./privacy.cjs');
const Harness = require('./harness.cjs');
function identity(root) {
  const real = fs.realpathSync(root),
    { dev, ino } = fs.statSync(real);
  if (!fs.statSync(real).isDirectory() || [os.homedir(), '/'].includes(real))
    throw Error('请选择具体的项目目录');
  return { root: real, dev, ino };
}
function valid(p) {
  try {
    const x = identity(p.root);
    return x.root === p.root && x.dev === p.dev && x.ino === p.ino;
  } catch {
    return false;
  }
}
function match(projects, file) {
  if (!file || !path.isAbsolute(file)) return;
  try {
    const real = fs.realpathSync(file);
    const matches = projects.filter(
      (p) => valid(p) && (real === p.root || real.startsWith(p.root + '/'))
    );
    if (matches.length === 1) return matches[0];
  } catch {}
}
function save(file, data) {
  const tmp = file + '.' + randomUUID();
  fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
class Hub {
  constructor(dir, home, actions) {
    this.actions = actions;
    this.dir = dir;
    this.grants = path.join(home, 'fusion-grants');
    fs.mkdirSync(this.grants, { recursive: true, mode: 0o700 });
    for (const file of fs.readdirSync(this.grants))
      if (/^fusion-[a-f0-9-]{36}\.json$/.test(file)) fs.unlinkSync(path.join(this.grants, file));
    this.file = path.join(dir, 'fusion-v1.json');
    this.active = new Map();
    this.pending = new Map();
    this.status = {
      native: false,
      mic: false,
      warming: false,
      failure: '',
      voice: '连接中',
      vision: '连接中',
    };
    this.data = { projects: [], tasks: [], model: null };
    if (fs.existsSync(this.file)) {
      this.data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      for (const t of this.data.tasks)
        if (!t.done) {
          t.state = '上次中断';
          t.done = true;
          t.approval = null;
        }
    }
  }
  snapshot() {
    return { ...this.data, status: this.status };
  }
  publish(persist = true) {
    if (persist) save(this.file, this.data);
    this.actions.refresh(this.snapshot());
  }
  add(root) {
    const p = identity(root);
    if (!this.data.projects.some((x) => valid(x) && x.root === p.root)) {
      this.data.projects = this.data.projects.filter((x) => x.root !== p.root);
      this.data.projects.push({ ...p, cloud: false });
    }
    this.publish();
    return p.root;
  }
  grantFile(t) {
    return path.join(this.grants, t.id + '.json');
  }
  revoke(root, remove = false) {
    const p = this.data.projects.find((x) => x.root === root);
    if (!p) return;
    p.cloud = false;
    for (const h of this.active.values())
      if (h.task.root === root) {
        fs.rmSync(this.grantFile(h.task), { force: true });
        void h.cancel();
      }
    if (remove) this.data.projects = this.data.projects.filter((x) => x !== p);
    this.publish();
  }
  addTask(t) {
    this.data.tasks.unshift(t);
    this.data.tasks = this.data.tasks.filter((x, i) => i < 100 || !x.done);
    this.publish();
  }
  record(text) {
    this.addTask({
      id: randomUUID(),
      text: '本机助手',
      state: '本机回复',
      time: Date.now(),
      log: [clean(text).slice(0, 3500)],
      done: true,
    });
  }
  decide(id, allow) {
    const fn = this.pending.get(id);
    if (!fn) return;
    this.pending.delete(id);
    fn(allow === true);
  }
  async submit(text, root) {
    text = clean(text.trim()).slice(0, 4000);
    if (!text) throw Error('请填写任务');
    const p = this.data.projects.find((x) => x.root === root);
    if (!p || !valid(p)) throw Error('请重新选择并授权项目');
    if (!p.cloud) {
      const accepted = await this.actions.consent(p.root);
      if (!accepted) return false;
      if (!valid(p) || !this.data.projects.includes(p)) throw Error('项目已变更');
      p.cloud = true;
    }
    if ([...this.active.values()].some((h) => h.task.root === root))
      throw Error('当前项目已有任务运行，请等待完成或先停止');
    const t = {
      id: 'fusion-' + randomUUID(),
      text,
      root,
      time: Date.now(),
      state: '正在连接',
      log: [],
      done: false,
    };
    const notify = (state, line, done = false) => {
      t.state = state;
      t.done = done;
      if (line && line !== t.log.at(-1)) t.log.push(clean(line).slice(0, 12000));
      t.log = t.log.slice(-50);
      if (done) {
        this.active.delete(t.id);
        fs.rmSync(this.grantFile(t), { force: true });
        if (t.approval) this.decide(t.approval.id, false);
        t.approval = null;
      }
      this.publish();
      this.actions.native(
        done && !this.active.size ? 'done' : 'progress',
        path.basename(root) + ' · ' + state + '\n' + (line || '').slice(0, 180)
      );
    };
    const h = new Harness(
      this.actions.base(),
      t,
      notify,
      (reason, id) =>
        new Promise((resolve) => {
          t.approval = { id, reason };
          this.pending.set(id, (value) => {
            t.approval = null;
            this.publish();
            resolve(value);
          });
          notify('等待确认', reason);
          this.actions.show();
        })
    );
    h.withdraw = (id) => this.decide(id, false);
    save(this.grantFile(t), identity(root));
    this.active.set(t.id, h);
    this.addTask(t);
    try {
      await h.start(this.data.model);
    } catch (err) {
      h.finish('失败', err.message);
    }
    return true;
  }
  async close() {
    await Promise.allSettled([...this.active.values()].map((h) => h.cancel()));
    for (const h of this.active.values()) h.finish('退出中断', '退出前未核实最终结果');
  }
}
module.exports = { Hub, match, valid, identity };
