// Keep comparison drafts out of the live transcript until an answer is chosen.
(function () {
  'use strict';
  const label = (zh, en) => (document.documentElement.lang === 'en' ? en : zh);
  function button(text, className, click) {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = className;
    el.textContent = text;
    el.addEventListener('click', click);
    return el;
  }

  async function stream(body, headers, controller, paint) {
    let idle;
    const reset = () => {
      clearTimeout(idle);
      idle = setTimeout(
        () => controller.abort(new DOMException('Timeout', 'TimeoutError')),
        120000
      );
    };
    reset();
    try {
      const res = await fetch('/api/chat', {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok || !res.body) {
        const error = await res.json().catch(() => null);
        throw Error(error?.error || 'HTTP ' + res.status);
      }
      let text = '',
        pending = '',
        event = '',
        finished = false,
        usage;
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      try {
        while (!finished) {
          const part = await reader.read();
          reset();
          const lines = (pending + (part.value || '')).split(/\r?\n/);
          pending = part.done ? '' : lines.pop();
          for (const line of lines) {
            if (line.startsWith('event:')) event = line.slice(6).trim();
            if (!line.startsWith('data:')) continue;
            const data = JSON.parse(line.slice(5));
            if (event === 'error' || (event === 'done' && data.error))
              throw Error(data.message || label('生成失败', 'Generation failed'));
            if (event === 'delta') text += data.token || '';
            if (event === 'done') {
              text = data.fullResponse || text;
              usage = window.HLabsUtils.sanitizeUsage(data.usage);
              finished = true;
              break;
            }
          }
          paint(text);
          if (part.done) break;
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      if (!finished || !text.trim()) throw Error(label('未收到完整回答', 'Incomplete response'));
      return { role: 'assistant', content: text, modelId: body.model, usage };
    } finally {
      clearTimeout(idle);
    }
  }

  function create({
    state,
    dom,
    getConv,
    uid,
    messageForNode,
    addConversation,
    adoptModel,
    showToast,
    openSettings,
    serialize,
    authHeaders,
    recordUsage,
    readComposerText,
    maxChars,
  }) {
    let saving = false;
    async function branch(parent, history, title, extra = []) {
      if (saving || state.isStreaming || parent?.id !== getConv()?.id) return false;
      const now = Date.now();
      const ticket = location.pathname;
      saving = true;
      try {
        const saved = await window.HLabsStorage.saveConversation(
          {
            id: uid(),
            projectId: parent?.projectId || state.activeProjectId,
            title: title.slice(0, 100),
            messages: structuredClone([...history, ...extra]),
            ...(parent && history.length
              ? { branchFrom: { id: parent.id, count: history.length } }
              : {}),
            createdAt: now,
            updatedAt: now,
          },
          { baseRev: 0 }
        );
        if (saved.conflict) throw Error();
        addConversation(saved, ticket === location.pathname && !state.isStreaming);
        return true;
      } catch {
        showToast(label('保存失败，原会话已保留', 'Save failed. Original chat preserved.'));
        return false;
      } finally {
        saving = false;
      }
    }

    function decorate(node, msg) {
      const user = node.classList.contains('message-user');
      const bar = user ? node : node.querySelector('.message-actions');
      if (!bar || bar.querySelector('.branch-btn')) return;
      const action = button('', 'action-btn branch-btn', async () => {
        if (state.isStreaming) return showToast(label('请先停止生成', 'Stop generation first'));
        const parent = getConv();
        const index = parent?.messages?.indexOf(messageForNode(node));
        if (!(index >= 0)) return;
        const title =
          label('分支 · ', 'Branch · ') +
          (parent.title === '…' ? parent.messages[0].content : parent.title);
        if (await branch(parent, parent.messages.slice(0, index + 1), title)) {
          showToast(label('已创建分支，原对话已保留', 'Branch saved. Original kept.'));
        }
      });
      action.title = label('从这里创建分支', 'Branch from here');
      action.setAttribute('aria-label', action.title);
      action.innerHTML =
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="6" cy="5" r="2.6"/><circle cx="6" cy="19" r="2.6"/><circle cx="18" cy="5" r="2.6"/><path d="M6 8v8m12-8c0 6-12 1-12 8"/></svg>';
      if (user) bar.prepend(action);
      else bar.append(action);
      const parent = getConv();
      if (user && parent?.branchFrom && msg === parent.messages[0]) {
        const back = button(label('返回原对话', 'Original chat'), 'branch-back', async () => {
          if (state.isStreaming) return;
          const id = parent.branchFrom.id;
          if (await window.HLabsStorage.getConversation(id)) window.__switchConv(id);
          else showToast(label('原对话已不存在', 'Original unavailable'));
        });
        node.append(back);
      }
    }

    function open() {
      if (state.isStreaming) return showToast(label('请先停止生成', 'Stop generation first'));
      if (state.attachments.length || state.textAttachments.length)
        return showToast(
          label('对比仅支持文字，请先移除附件', 'Remove attachments to compare text')
        );
      const models = state.modelList.filter((m) => m.available !== false);
      const parent = getConv();
      const dialog = document.createElement('dialog');
      dialog.className = 'compare-dialog';
      dialog.setAttribute('aria-labelledby', 'compare-title');
      dialog.innerHTML =
        '<header><h2 id="compare-title"></h2></header><div class="compare-form"><textarea rows="3" dir="auto"></textarea><div class="compare-models"></div><label class="compare-history"><input type="checkbox"><span></span></label><footer><p role="status"></p></footer></div><section class="compare-results" hidden></section>';
      const find = (s) => dialog.querySelector(s);
      find('h2').textContent = label('多模型对比', 'Compare models');
      const close = button('×', 'compare-close', () => dialog.close());
      close.setAttribute('aria-label', label('关闭', 'Close'));
      find('header').append(close);
      const input = find('textarea');
      input.value = readComposerText(dom.inputContent);
      input.maxLength = maxChars;
      input.placeholder = label(
        '输入要交给不同模型的同一个问题…',
        'Ask each model the same question…'
      );
      input.setAttribute('aria-label', label('对比问题', 'Question'));
      const hint = find('footer p');
      const include = find('input');
      find('.compare-history').hidden = !parent?.messages?.length;
      find('.compare-history span').textContent = label(
        '附带当前对话上下文',
        'Include current chat history'
      );
      const checks = models.map((model, i) => {
        const row = document.createElement('label');
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.value = String(i);
        box.checked = i === models.findIndex((m) => m.id === state.model);
        const name = document.createElement('span');
        name.textContent = model.displayName;
        const provider = document.createElement('small');
        provider.textContent = model.provider;
        row.append(box, name, provider);
        find('.compare-models').append(row);
        return box;
      });
      const chosen = () => models.filter((_, i) => checks[i].checked);
      const controllers = new Set();
      const cancel = () => {
        for (const c of controllers) c.abort();
      };
      const run = button(label('开始对比', 'Compare'), 'compare-primary', start);
      const settings = button(label('配置模型', 'Configure models'), 'compare-primary', () => {
        dialog.close();
        openSettings('models');
      });
      find('footer').append(models.length < 2 ? settings : run);
      function update() {
        const count = chosen().length;
        checks.forEach((box) => (box.disabled = !box.checked && count >= 3));
        run.disabled = count < 2 || !input.value.trim() || input.value.length > maxChars;
        hint.textContent =
          models.length < 2
            ? label('请先启用至少两个模型', 'Enable at least two models first')
            : label(
                '选 2–3 个模型。分别发送，按各自用量计费。',
                'Pick 2–3 models. Each request may incur charges.'
              );
      }
      input.oninput = update;
      find('.compare-models').onchange = update;
      update();
      const results = find('.compare-results');
      let generation = 0;
      const back = button(label('调整对比', 'Edit'), 'compare-edit', () => {
        generation++;
        cancel();
        results.replaceChildren();
        results.hidden = true;
        find('.compare-form').hidden = false;
        back.hidden = true;
        input.focus();
      });
      back.hidden = true;
      close.before(back);
      function start() {
        if (run.disabled) return;
        const epoch = ++generation;
        const history = include.checked ? (parent?.messages || []).slice() : [];
        const user = { role: 'user', content: input.value.trim() };
        const messages = serialize([...history, user], user);
        const selected = chosen();
        find('.compare-form').hidden = true;
        back.hidden = false;
        results.hidden = false;
        results.style.setProperty('--columns', selected.length);
        const question = document.createElement('p');
        question.textContent = user.content;
        results.append(question);
        for (const model of selected) {
          const card = document.createElement('article');
          card.innerHTML =
            '<div class="compare-heading"><strong></strong><small></small></div><div class="compare-text" tabindex="0" dir="auto"></div><footer><small role="status"></small></footer>';
          card.querySelector('strong').textContent = model.displayName;
          card.querySelector('small').textContent = model.provider;
          const output = card.querySelector('.compare-text');
          const status = card.querySelector('footer small');
          results.append(card);
          const pick = button(label('采用并继续', 'Use answer'), 'compare-primary', async () => {
            pick.disabled = true;
            if (
              await branch(parent, history, model.displayName + ' · ' + user.content, [
                user,
                answer,
              ])
            ) {
              if (readComposerText(dom.inputContent) === user.content)
                dom.inputContent.textContent = '';
              adoptModel(model);
              dialog.close();
            } else {
              pick.disabled = false;
              status.textContent = label('保存失败，请重试', 'Could not save');
            }
          });
          let answer;
          const control = button('', 'compare-edit', () => {});
          card.querySelector('footer').append(control, pick);
          async function generate() {
            const controller = new AbortController();
            controllers.add(controller);
            const began = performance.now();
            status.textContent = label('生成中…', 'Generating…');
            output.textContent = '';
            pick.hidden = true;
            control.textContent = label('停止', 'Stop');
            control.onclick = () => controller.abort();
            let frame = 0;
            let pending = '';
            try {
              answer = await stream(
                {
                  messages,
                  model: model.id,
                  baseUrl: model.baseUrl,
                  apiKey: model.apiKey || undefined,
                  apiFormat: model.apiFormat,
                  thinkingDepth: window.HLabsUtils.normalizeThinkingDepth(
                    model,
                    model.id === state.model ? state.thinkingDepth : model.chatEffort
                  ),
                  contextWindow:
                    window.HLabsUtils.parseContextLength(model.contextLength) || undefined,
                  searchEnabled: false,
                },
                { 'Content-Type': 'application/json', ...authHeaders() },
                controller,
                (text) => {
                  pending = text;
                  if (!frame)
                    frame = requestAnimationFrame(() => {
                      frame = 0;
                      output.textContent = pending;
                    });
                }
              );
              if (epoch !== generation) return;
              output.textContent = answer.content;
              if (answer.usage) recordUsage(model.id, answer.usage);
              status.textContent =
                ((performance.now() - began) / 1000).toFixed(1) +
                ' s' +
                (answer.usage?.total_tokens ? ' · ' + answer.usage.total_tokens + ' tokens' : '');
              pick.hidden = false;
            } catch (err) {
              if (pending) output.textContent = pending;
              status.textContent = controller.signal.aborted
                ? controller.signal.reason?.name === 'TimeoutError'
                  ? label('响应超时', 'Timeout')
                  : label('已停止', 'Stopped')
                : err.message;
            } finally {
              cancelAnimationFrame(frame);
              controllers.delete(controller);
              control.textContent = label('重试', 'Retry');
              control.onclick = generate;
            }
          }
          void generate();
        }
      }
      dialog.onclose = () => {
        generation++;
        cancel();
        dialog.remove();
      };
      document.body.append(dialog);
      dialog.showModal();
      input.focus();
    }
    return { decorate, open };
  }
  window.HLabsChatChoices = { create };
})();
