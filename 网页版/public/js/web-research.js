(() => {
  'use strict';
  const l = (zh, en) => (document.documentElement.lang === 'en' ? en : zh);
  const engineName = (engine) => (engine === 'tavily' ? 'Tavily' : 'Bing');
  const labels = {
    planning: () => l('拆解问题', 'Planning'),
    search: () => l('检索资料', 'Searching'),
    read: () => l('阅读与核对', 'Reviewing'),
    assess: () => l('检查证据缺口', 'Checking coverage'),
    write: () => l('整理回答', 'Synthesizing'),
  };
  function settings(panel, { state, probeHealth, authHeaders, paint, setDepth }) {
    const pref = state.webSearch;
    const field = (id) => panel.querySelector('#ws-' + id);
    const row = (title, detail, control) =>
      `<div class="ws-row"><div><strong>${title}</strong><p>${detail}</p></div>${control}</div>`;
    const toggle = (id, name, checked) =>
      `<input id="ws-${id}" class="ws-toggle" type="checkbox" role="switch" aria-label="${name}" ${checked ? 'checked' : ''}>`;
    const select = (id, name, choices, value) =>
      `<select id="ws-${id}" aria-label="${name}">${choices.map(([key, label]) => `<option value="${key}" ${key === value ? 'selected' : ''}>${label}</option>`).join('')}</select>`;
    const on = l('联网搜索', 'Web search'),
      clarify = l('研究前提问', 'Ask before research'),
      mode = l('搜索时机', 'When to search'),
      provider = l('搜索引擎', 'Search engine'),
      depth = l('研究深度', 'Depth');
    panel.innerHTML = `
      <header class="settings-panel-head"><h2>${on}</h2><p>${l('管理普通对话和深度研究使用的搜索服务。', 'Choose how conversations and research use the web.')}</p></header>
      <div class="ws-block">
        ${row(l('普通对话联网', 'Use in chat'), l('与输入框的联网开关同步。', 'Linked to the switch in the composer.'), toggle('enabled', on, pref.enabled))}
        ${row(
          mode,
          l(
            '自动模式会判断问题是否需要外部信息。',
            'Auto decides when external information is needed.'
          ),
          select(
            'mode',
            mode,
            [
              ['auto', l('自动判断', 'Automatic')],
              ['always', l('每次搜索', 'Every turn')],
            ],
            pref.mode
          )
        )}
      </div>
      <h3>${l('搜索服务', 'Search service')}</h3>
      <div class="ws-block">
        ${row(
          provider,
          l('自动选择会优先使用已配置的 Tavily。', 'Auto prefers Tavily when configured.'),
          select(
            'provider',
            provider,
            [
              ['auto', l('自动选择', 'Automatic')],
              ['bing', 'Bing'],
              ['tavily', 'Tavily'],
            ],
            pref.provider
          )
        )}
        <div id="ws-key-row">
          <label for="ws-key">Tavily API Key</label>
          <div class="ws-key-entry"><input type="password" id="ws-key" maxlength="512" autocomplete="off" spellcheck="false"><button id="ws-key-save" type="button" disabled>${l('保存', 'Save')}</button><button id="ws-key-clear" type="button">${l('移除', 'Remove')}</button></div>
          <p>${l('密钥仅保存在本端。留空时可使用服务端密钥。', 'Stored only in this client. Leave blank to use the server key.')}</p>
        </div>
        <div class="ws-row ws-probe"><div><strong id="ws-engine"></strong><p id="ws-result" role="status"></p></div><button id="ws-test" type="button">${l('测试连接', 'Test connection')}</button></div>
      </div>
      <h3>${l('深度研究', 'Deep research')}</h3>
      <div class="ws-block">
        ${row(
          depth,
          l(
            '快速适合查证，深入会多轮检索并整理大纲。',
            'Quick checks facts. Deep collects evidence across rounds.'
          ),
          select(
            'depth',
            depth,
            [
              ['quick', l('快速', 'Quick')],
              ['deep', l('深入', 'Deep')],
            ],
            state.deepResearch.preset
          )
        )}
        ${row(clarify, l('需要时先确认范围，关闭后直接生成报告。', 'Clarify the scope when needed, or start immediately.'), toggle('clarify', clarify, pref.clarify))}
      </div>
      <p class="ws-note">${l('深度研究会单次联网。搜索服务会收到生成的检索词，可能包含问题中的信息。测试连接会搜索一次 Mozilla Firefox，Tavily 可能计费。', 'Research uses the web for one turn. Generated queries may contain details from your question. Testing searches for Mozilla Firefox once and may use Tavily credits.')}</p><p id="ws-save" role="status"></p>`;
    let server, pending;
    const engine = () =>
      pref.provider === 'auto' ? (pref.apiKey ? 'tavily' : server) : pref.provider;
    function refresh() {
      pending?.abort();
      pending = null;
      field('test').disabled = false;
      field('key-row').hidden = pref.provider === 'bing';
      field('key').placeholder = pref.apiKey
        ? l('已保存，输入新密钥可替换', 'Saved · enter a replacement')
        : l('选填', 'Optional');
      field('key-clear').hidden = !pref.apiKey;
      const provider = engine();
      field('engine').textContent = provider
        ? l('当前使用 ', 'Selected · ') + engineName(provider)
        : l('自动选择', 'Automatic');
      field('result').textContent =
        provider === 'tavily' && server === 'bing' && !pref.apiKey
          ? l('需要配置 Tavily 密钥', 'Tavily key required')
          : provider === 'bing'
            ? l('读取搜索结果页，无需密钥', 'Uses results pages without an API key')
            : provider === 'tavily'
              ? l('深入研究时请求网页正文', 'Requests page text in deep mode')
              : l('可测试实际可用性', 'Test to check availability');
      field('result').className = '';
    }
    refresh();
    probeHealth().then((data) => {
      if (!field('enabled') || field('enabled') !== initial) return;
      server = data?.search?.provider;
      if (!pending && !field('result').className) refresh();
    });
    const initial = field('enabled');
    async function save() {
      paint();
      try {
        await window.HLabsStorage.setSetting('webSearch', { ...pref });
        field('save').textContent = '';
      } catch {
        field('save').textContent = l(
          '保存失败，设置仅在本次会话生效。',
          'Save failed. Changes apply to this session only.'
        );
      }
    }
    for (const name of ['enabled', 'mode', 'provider', 'clarify']) {
      const el = field(name);
      el.onchange = () => {
        pref[name] = el.type === 'checkbox' ? el.checked : el.value;
        if (name === 'provider') refresh();
        void save();
      };
    }
    field('depth').onchange = () => setDepth(field('depth').value);
    const input = field('key');
    input.oninput = () => {
      field('key-save').disabled = !input.value.trim();
      refresh();
    };
    function updateKey(key) {
      pref.apiKey = key;
      input.value = '';
      input.oninput();
      void save();
    }
    field('key-save').onclick = () => updateKey(input.value.trim());
    input.onkeydown = (e) => {
      if (e.key === 'Enter' && input.value.trim()) {
        e.preventDefault();
        field('key-save').click();
      }
    };
    field('key-clear').onclick = () => updateKey('');
    field('test').onclick = async () => {
      const result = field('result');
      const controller = new AbortController();
      pending = controller;
      field('test').disabled = true;
      result.className = '';
      result.textContent = l('正在连接…', 'Checking…');
      try {
        const res = await fetch('/api/research/probe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeaders() },
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(32000)]),
          body: JSON.stringify({
            searchProvider: pref.provider,
            searchApiKey:
              pref.provider === 'bing' ? undefined : input.value.trim() || pref.apiKey || undefined,
          }),
        });
        const data = await res.json();
        if (pending !== controller || initial !== field('enabled')) return;
        if (!res.ok && data.reason !== 'missing') throw Error();
        field('engine').textContent =
          (input.value.trim() && pref.provider !== 'bing'
            ? l('未保存的密钥 · ', 'Unsaved key · ')
            : '') + engineName(data.engine);
        result.className = data.count ? 'ws-ok' : 'ws-error';
        result.textContent =
          data.reason === 'missing'
            ? l('请先填写密钥', 'Enter a key')
            : data.count
              ? l('连接成功', 'Connected') + ' · ' + data.elapsedMs + ' ms'
              : l('服务响应正常，未返回匹配结果', 'Connected, no matches');
      } catch {
        if (pending !== controller || initial !== field('enabled')) return;
        result.className = 'ws-error';
        result.textContent = l('连接失败，请检查网络或密钥', 'Check the connection or key');
      } finally {
        if (pending === controller && initial === field('enabled')) {
          pending = null;
          field('test').disabled = false;
        }
      }
    };
  }
  function sources(drawer, list) {
    drawer.querySelector('.ws-filter')?.remove();
    const filter = document.createElement('div');
    filter.className = 'ws-filter';
    const items = [...list.querySelectorAll('a')];
    const input = document.createElement('input');
    input.type = 'search';
    input.placeholder = l('筛选标题、网站或摘要', 'Filter titles, sites or excerpts');
    input.setAttribute('aria-label', input.placeholder);
    const count = document.createElement('p');
    count.setAttribute('role', 'status');
    input.oninput = () => {
      const query = input.value.toLowerCase().trim();
      const hosts = new Set();
      let n = 0;
      for (const item of items) {
        item.hidden = !(item.textContent + ' ' + item.hostname).toLowerCase().includes(query);
        if (!item.hidden) {
          n++;
          hosts.add(item.hostname);
        }
      }
      count.textContent = n
        ? l(n + ' 条来源 · ' + hosts.size + ' 个网站', n + ' sources · ' + hosts.size + ' sites')
        : l('没有匹配的来源', 'No matching sources');
      list.scrollTop = 0;
    };
    filter.append(input, count);
    list.before(filter);
    input.oninput();
  }
  function progress(body, stage, meta) {
    let root = body.querySelector('.ws-progress');
    if (!root) {
      root = document.createElement('section');
      root.className = 'ws-progress process-step';
      root.innerHTML =
        '<div class="ws-caption"></div><div class="ws-track" aria-hidden="true"><i></i><i></i><i></i><i></i></div><div class="ws-queries"></div>';
      body.prepend(root);
    }
    const phase = { planning: 0, search: 1, read: 2, assess: 2, write: 3, done: 4 }[stage];
    root.querySelectorAll('i').forEach((el, i) => {
      el.classList.toggle('is-filled', i <= phase);
    });
    root.querySelector('.ws-caption').textContent = [
      meta.engine && engineName(meta.engine),
      meta.round && l('第 ' + meta.round + ' 轮', 'Round ' + meta.round),
      labels[stage]?.() || l('检索记录', 'Search history'),
      meta.count && l(meta.count + ' 条结果', meta.count + ' results'),
    ]
      .filter(Boolean)
      .join(' · ');
    const queries = root.querySelector('.ws-queries');
    if (Array.isArray(meta.queries) && queries.children.length !== meta.queries.length) {
      queries.replaceChildren();
      for (const query of meta.queries.slice(0, 50)) {
        const chip = document.createElement('span');
        chip.textContent = query;
        queries.append(chip);
      }
    }
  }
  function warning(body, before = null) {
    const note = document.createElement('p');
    note.className = 'ws-incomplete';
    note.textContent = l(
      '部分资料未能核实，回答可能缺少最新信息。',
      'Some sources could not be verified. Details may be out of date.'
    );
    body.insertBefore(note, before);
  }
  window.HLabsWebResearch = { settings, sources, progress, warning };
})();
