'use strict';
const { randomUUID } = require('node:crypto');
const { clean } = require('./privacy.cjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
class Harness {
  constructor(base, task, notify, ask) {
    this.base = base;
    this.task = task;
    this.notify = notify;
    this.ask = ask;
    this.seq = -1;
    this.started = false;
    this.dead = false;
    this.jobs = [];
    this.queue = [];
    this.answers = new Set();
  }
  async rpc(method, request) {
    const rpcId = randomUUID();
    const args = method === '$events/result' ? request : { request };
    const r = await fetch(this.base + '/harness/api/' + method, {
      method: 'POST',
      signal: AbortSignal.timeout(15000),
      headers: { ...this.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args } }),
    });
    if (!r.ok) throw Error('Harness 请求失败 ' + r.status);
    const { result, rpcId: id } = await r.json();
    if (id !== rpcId || !result.ok)
      throw Error('Harness · ' + (result.error?.code || '请求未确认'));
    return result.value;
  }
  stream(endpoint, request) {
    this.socket.send(
      JSON.stringify({
        type: 'open',
        streamId: endpoint,
        endpoint,
        payload: { args: request ? { request } : {} },
      })
    );
  }
  async connect() {
    if (this.dead) throw Error('任务已停止');
    const start = await fetch(this.base + '/api/dsh/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: this.base },
      body: JSON.stringify({ confirm: true }),
      signal: AbortSignal.timeout(10000),
    });
    await start.body?.cancel();
    if (!start.ok && start.status !== 409) throw Error('Code 服务启动失败');
    let auth;
    for (let attempt = 0; attempt < 90; attempt++) {
      if (this.dead) throw Error('任务已停止');
      auth = await fetch(this.base + '/harness/', {
        redirect: 'manual',
        signal: AbortSignal.timeout(10000),
      });
      if (auth.status !== 503) break;
      await auth.body?.cancel();
      if (!attempt) this.notify('正在连接', '正在启动 Code…');
      await sleep(500);
    }
    if (this.dead) throw Error('任务已停止');
    const cookie = auth.headers.get('set-cookie')?.split(';')[0];
    if (!cookie || auth.status !== 303) throw Error('Code 服务尚未就绪，请稍后重试');
    this.headers = { cookie, origin: this.base };
    this.client = null;
    this.snapshot = false;
    const ws = (this.socket = new WebSocket(
      this.base.replace(/^http/, 'ws') + '/harness/api/remote.mux',
      { headers: this.headers }
    ));
    ws.onopen = () => {
      this.stream('$events');
      this.stream('session/control');
    };
    ws.onmessage = (evt) => {
      if (this.dead || this.socket !== ws) return;
      try {
        const f = JSON.parse(evt.data);
        if (f.type === 'error') {
          ws.close();
          return;
        }
        if (f.type === 'item') this.frame(f.streamId, f.value);
      } catch {
        ws.close();
      }
    };
    ws.onerror = () => ws.close();
    ws.onclose = () => {
      if (this.started && !this.dead && this.socket === ws && !this.reconnecting)
        void this.resume();
    };
    await this.wait(() => this.client);
  }
  async wait(condition) {
    for (let n = 0; n < 150; n++) {
      if (this.dead) throw Error('任务已停止');
      if (condition()) return;
      await sleep(50);
    }
    throw Error('等待 Harness 超时');
  }
  async follow() {
    this.stream('session/follow', {
      address: { kind: 'session', sessionId: this.task.id },
      maxMessages: 100,
    });
    await this.wait(() => this.snapshot);
  }
  async resume() {
    this.reconnecting = true;
    this.notify('重新连接', '仅同步任务事件，不重复提交');
    for (const ms of [500, 1500, 3500]) {
      await sleep(ms);
      if (this.dead) return;
      try {
        await this.connect();
        await this.follow();
        this.reconnecting = false;
        return;
      } catch {
        this.socket?.close();
      }
    }
    if (!this.dead) this.finish('连接中断', '无法核实完成状态，请到 Code 检查当前会话。');
  }
  async start(model) {
    await this.connect();
    const { workspace } = await this.rpc('workspace/create', { path: this.task.root });
    if (workspace.path !== this.task.root) throw Error('工作区路径变化，已中止');
    const { sessionId } = await this.rpc('session/create', {
      workspaceId: workspace.workspaceId,
      sessionId: this.task.id,
    });
    if (sessionId !== this.task.id) throw Error('会话不一致');
    if (model) await this.rpc('session/selectModel', { sessionId, ...model });
    await this.follow();
    if (this.dead) return;
    this.started = true;
    this.notify('执行中', '已连接 Code');
    await this.rpc('session/prompt', {
      sessionId,
      requestId: randomUUID(),
      mode: 'queue',
      content: [{ type: 'text', text: clean(this.task.text) }],
    });
  }
  frame(stream, f) {
    if (stream === 'session/control') {
      if (f.type === 'baseline') {
        this.jobs = f.value.jobs[this.task.id] || [];
        this.queue = f.value.queues[this.task.id] || [];
      } else if (f.sessionId === this.task.id) {
        if (f.type === 'queue') this.queue = f.items;
        if (f.type === 'jobs') this.jobs = f.jobs;
      }
      if (this.ended) this.settle();
    } else if (stream === 'session/follow') {
      if (f.type === 'snapshot') {
        this.snapshot = true;
        for (const item of f.records) this.event(item.event);
      } else if (f.type === 'event') this.event(f.event);
    } else if (f.type === 'ready') this.client = f.clientId;
    else if (f.type === 'cancel' && this.answers.delete(f.eventId)) {
      this.withdraw?.(f.eventId);
      this.task.approval = null;
      this.notify('执行中', '审批已处理');
    } else if (f.type === 'waterfall') void this.answer(f);
    else if (f.type === 'emit' && f.args?.[0] === this.task.id && f.event === 'api-session/error')
      this.finish(
        this.rejected ? '已拒绝' : '失败',
        this.rejected ? '已拒绝操作，任务停止' : 'Code 执行出错，请检查权限、模型和会话记录'
      );
  }
  async answer(f) {
    let outcome = { kind: 'next' };
    const clientId = this.client;
    if (f.agentId === this.task.id && f.event === 'approval/request') {
      this.answers.add(f.eventId);
      const allowed = await this.ask(
        clean(f.request.toolName + ' · ' + (f.request.reason || '请求执行操作')),
        f.eventId
      );
      if (!this.answers.delete(f.eventId) || this.dead || clientId !== this.client) return;
      this.rejected = !allowed;
      outcome = { kind: 'result', value: allowed ? 'allowed-once' : 'rejected' };
    }
    try {
      await this.rpc('$events/result', { clientId, eventId: f.eventId, outcome });
    } catch {
      if (!this.dead) this.notify('待核实', '审批结果未确认，请在 Code 查看');
    }
  }
  event(e) {
    if (!e || e.seq <= this.seq || this.dead) return;
    this.seq = e.seq;
    const d = e.data || {};
    if (e.type === 'turn/start') this.notify('执行中', '开始处理');
    if (e.type === 'tool/call' && ['edit', 'write'].includes(d.name)) {
      try {
        const arg = typeof d.arguments === 'string' ? JSON.parse(d.arguments) : d.arguments;
        const lines = (text, prefix) =>
          String(text || '')
            .split('\n')
            .map((s) => prefix + s)
            .join('\n');
        const before = d.name === 'edit' ? lines(arg.old_string, '- ') + '\n' : '';
        const after = lines(arg.new_string ?? arg.content, '+ ');
        const change = clean(arg.file_path + ' · ' + d.name + '\n' + before + after);
        this.task.changes = [...(this.task.changes || []), change.slice(0, 4000)].slice(-20);
      } catch {
        /* Raw tool invocation remains available in the execution log. */
      }
    }
    if (e.type === 'tool/call')
      this.notify('执行中', clean(d.name + ' ' + String(d.arguments || '').slice(0, 800)));
    if (e.type === 'tool/result') {
      const parts = d.message?.content?.flatMap((b) => b.content || []) || [];
      const output = clean(
        parts
          .map((b) => b.text)
          .filter(Boolean)
          .join('\n') || '工具已返回'
      );
      if (
        d.message?.isError ||
        d.message?.content?.some((b) => b.isError) ||
        /^(?:Error:|Command failed|Exit code[: ]+[1-9]|Process exited with code [1-9])/im.test(
          output
        )
      ) {
        this.toolWarning = true;
      }
      this.notify('执行中', output.slice(0, 3500));
    }
    if (e.type === 'assistant/message') {
      const text = (d.message?.content || [])
        .filter((b) => b.type === 'text')
        .map((b) => b.text)
        .join('\n');
      if (text) {
        this.response = clean(text).slice(0, 12000);
        this.notify('执行中', this.response);
      }
    }
    if (e.type === 'turn/end') {
      this.ended = d.reason?.kind || 'unknown';
      this.settle();
    }
  }
  settle() {
    if (
      this.dead ||
      this.queue.length ||
      this.jobs.some((j) => ['running', 'stopping'].includes(j.status))
    )
      return;
    if (this.ended === 'completed' && this.toolWarning)
      this.finish('需核对', '执行中有工具报错，请展开记录核对结果。' + (this.response || ''));
    else if (this.ended === 'completed')
      this.finish('已完成', this.response || '本轮已结束，请查看 Code 记录。');
    else if (['cancelled', 'aborted', 'canceled'].includes(this.ended) || this.stopping)
      this.finish('已停止', '已收到任务结束事件');
    else this.finish('失败', 'Code 任务未完成，请检查模型和执行记录。');
  }
  async cancel() {
    if (this.dead) return;
    this.stopping = true;
    if (!this.started) {
      this.finish('已停止', '未提交');
      return;
    }
    this.notify('正在停止', '等待后台确认');
    try {
      await this.rpc('session/cancel', { sessionId: this.task.id });
    } catch {
      if (!this.dead) this.notify('待核实', '未收到停止确认，请检查 Code');
    }
  }
  finish(state, message) {
    if (this.dead) return;
    this.dead = true;
    this.socket?.close();
    this.notify(state, message, true);
  }
}
module.exports = Harness;
