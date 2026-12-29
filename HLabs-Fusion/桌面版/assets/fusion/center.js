const $ = (id) => document.getElementById(id),
  a = window.assistant;
function node(tag, text, cls) {
  let el = document.createElement(tag);
  if (text) el.textContent = text;
  if (cls) el.className = cls;
  return el;
}
function error(msg) {
  $('alert').hidden = !msg;
  $('alert').textContent = msg || '';
}
async function act(op, arg) {
  error();
  try {
    return await a.act(op, arg);
  } catch (e) {
    error(e.message.split('Error: ').pop());
  }
}
function button(text, fn, cls) {
  const el = node('button', text, cls);
  el.onclick = fn;
  return el;
}
function row(...kids) {
  const el = node('div', null, 'row');
  el.append(...kids);
  return el;
}
function page(name) {
  for (let el of document.querySelectorAll('section')) el.hidden = el.id !== name;
  for (let el of document.querySelectorAll('[data-page]'))
    el.classList.toggle('chosen', el.dataset.page === name);
}
for (let el of document.querySelectorAll('[data-page]')) el.onclick = () => page(el.dataset.page);
for (let el of document.querySelectorAll('[data-op]')) el.onclick = () => act(el.dataset.op);
$('add').onclick = $('add2').onclick = async () => {
  let root = await act('add');
  if (root) $('project').value = root;
};
$('clear').onclick = () => act('clear');
$('composer').onsubmit = async (e) => {
  e.preventDefault();
  if ($('submit').disabled) return;
  const text = $('input').value,
    root = $('project').value;
  if (!text.trim()) return error('请填写任务');
  if (!root) return error('请先选择允许操作的项目');
  $('submit').disabled = true;
  if (await act('submit', { text, root })) {
    if ($('input').value === text) $('input').value = '';
    $('hint').textContent = '任务已提交，可在下方跟踪进度。';
  }
  $('submit').disabled = false;
};
$('input').onkeydown = (e) => {
  if (e.metaKey && e.key === 'Enter' && !e.isComposing) {
    e.preventDefault();
    $('composer').requestSubmit();
  }
};
$('models').onsubmit = async (e) => {
  e.preventDefault();
  const provider = $('provider').value.trim(),
    model = $('model').value.trim();
  if (Boolean(provider) !== Boolean(model)) return error('请同时填写或清空两项');
  await act('model', { provider, model });
  if ($('alert').hidden) e.target.querySelector('button').textContent = '已保存';
};
$('models').oninput = () => {
  $('models').querySelector('button').textContent = '保存';
};
let last = '',
  queued,
  initialized = false;
function draft(d) {
  if (!d) return;
  page('tasks');
  if ($('input').value.trim() && $('input').value !== d.text) {
    queued = d;
    error('保留了你的草稿。请先提交或清空，再点击这里载入助手任务。');
    $('alert').onclick = () => {
      if (queued && !$('input').value.trim()) draft(queued);
    };
    return;
  }
  queued = null;
  error();
  $('input').value = d.text;
  $('project').value = d.root;
  $('hint').textContent = d.reason;
  $('input').focus();
}
const label = {
  ready: '就绪',
  starting: '启动中',
  loading: '加载中',
  error: '异常',
  sleeping: '待机',
  offline: '离线',
  unavailable: '不可用',
};
function update({ tasks, projects, status, model }) {
  $('native').textContent = status.failure || (status.native ? '本机助手在线' : '正在连接助手');
  $('dot').className = status.native && !status.failure ? 'on' : '';
  $('micText').textContent = status.mic
    ? '麦克风开启 · 直接对话'
    : status.warming
      ? '正在准备语音 · 麦克风未开启'
      : '麦克风已关闭';
  $('mic').textContent = status.warming ? '取消唤醒' : '停止聆听';
  $('mic').hidden = !status.mic && !status.warming;
  $('mic').disabled = !status.native || $('mic').hidden;
  $('reconnect').hidden = !status.failure || status.mic || status.warming;
  for (const op of ['show', 'select', 'settings']) {
    document.querySelector('[data-op="' + op + '"]').disabled = !status.native;
  }
  for (const key of ['voice', 'vision']) $(key).textContent = label[status[key]] || status[key];
  if (!initialized) {
    $('model').value = model?.model || '';
    $('provider').value = model?.provider || '';
    initialized = true;
  }
  let key = JSON.stringify([tasks, projects]);
  if (last === key) return;
  last = key;
  const selected = $('project').value;
  $('project').replaceChildren(new Option('选择工作区', ''));
  $('roots').replaceChildren();
  for (const p of projects) {
    const title = p.root.split('/').pop();
    $('project').add(
      new Option(
        projects.some((q) => q !== p && q.root.endsWith('/' + title)) ? p.root : title,
        p.root
      )
    );
    const card = node('article', null, 'card');
    card.append(
      row(node('strong', title), node('span', p.cloud ? '已授权云端编程' : '仅本机', 'tag')),
      node('p', p.root)
    );
    if (p.cloud) card.append(button('撤销云端授权', () => act('revoke', p)));
    card.append(button('移除项目', () => act('remove', p), 'danger'));
    $('roots').append(card);
  }
  $('project').value = projects.some((p) => p.root === selected) ? selected : '';
  $('count').textContent = tasks.filter((t) => !t.done).length || '';
  const open = [...document.querySelectorAll('details[open]')].map((d) => d.id);
  $('list').replaceChildren();
  if (!tasks.length) {
    const el = node('div', null, 'empty');
    el.append(
      node('span', '⌗'),
      node('b', '从一个报错开始'),
      node('p', '按 ⌃⌥R 圈选屏幕，再说“帮我修好它”。也可以在上方选择项目并输入任务。')
    );
    $('list').append(el);
  }
  for (const t of tasks) {
    const card = node('article', null, 'card');
    card.append(
      row(node('strong', t.text), node('span', t.state, 'tag')),
      node('p', (t.root || '本机') + '  ·  ' + new Date(t.time).toLocaleString())
    );
    if (t.log.length) card.append(node('pre', t.log.at(-1)));
    if (t.approval) {
      const id = t.approval.id;
      card.append(
        node('pre', t.approval.reason),
        row(
          button('拒绝', () => act('approve', { id, value: false }), 'danger'),
          button('允许一次', () => act('approve', { id, value: true }), 'primary')
        )
      );
    }
    if (t.changes?.length) {
      const changes = node('details');
      changes.id = t.id + '-changes';
      changes.open = open.includes(changes.id);
      changes.append(node('summary', '文件操作 · ' + t.changes.length));
      for (const entry of t.changes) changes.append(node('pre', entry));
      card.append(changes);
    }
    if (t.log.length > 1) {
      let more = node('details');
      more.id = t.id;
      more.open = open.includes(t.id);
      more.append(node('summary', '执行记录 · ' + t.log.length), node('pre', t.log.join('\n\n')));
      card.append(more);
    }
    if (!t.done) card.append(button('停止任务', () => act('cancel', { id: t.id }), 'danger'));
    if (t.done && t.root && projects.some((p) => p.root === t.root)) {
      card.append(
        button('载入草稿', () =>
          draft({
            root: t.root,
            text: t.text,
            reason: '已载入历史任务。请核对内容和项目后再提交。',
          })
        )
      );
    }
    $('list').append(card);
  }
}
a.connect(update, draft);
act('snapshot').then((data) => {
  if (data) {
    update(data.state);
    draft(data.draft);
  }
});
