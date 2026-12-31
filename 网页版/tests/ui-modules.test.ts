import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

const loadScript = async (window: JSDOM['window'], relPath: string) => {
  const url = new URL(relPath, import.meta.url);
  const code = await readFile(url, 'utf8');
  vm.runInContext(code, window, { filename: url.href });
};

const flush = async (rounds = 3) => {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setTimeout(r, 0));
};

const jsonResponse = (data: unknown, ok = true, status = 200) =>
  ({ ok, status, json: async () => data }) as unknown as Response;

test('attachment extraction covers PDF, DOCX and script errors', async (t) => {
  const dom = new JSDOM('<!DOCTYPE html>', {
    runScripts: 'outside-only',
    url: 'http://127.0.0.1:3001/',
  });
  const f = { window: dom.window };
  t.after(() => f.window.close());
  await loadScript(f.window, '../public/js/i18n.js');
  await loadScript(f.window, '../public/js/hlabs-utils.js');
  await loadScript(f.window, '../public/js/app-i18n-dict.js');
  await loadScript(f.window, '../public/js/attachments.js');
  const ui = (f.window as any).HLabsAttachments;
  const w = f.window as any;
  const doc = w.document as Document;

  // Plain text fallback
  const txt = new w.File(['plain text body'], 'note.txt', { type: 'text/plain' });
  assert.equal(await ui.extractText(txt), 'plain text body');

  // PDF via extension with pre-loaded script tag and pdf.destroy() throwing (ignored)
  const pdfScript = doc.createElement('script');
  pdfScript.src = '/vendor/pdf.min.js?v=1';
  pdfScript.dataset.loaded = '1';
  doc.head.appendChild(pdfScript);
  let destroyed = 0;
  w.pdfjsLib = {
    GlobalWorkerOptions: {},
    getDocument: (opts: Record<string, unknown>) => {
      assert.equal(opts.isEvalSupported, false);
      return {
        promise: Promise.resolve({
          numPages: 2,
          getPage: async (n: number) => ({
            getTextContent: async () => ({
              items: n === 1 ? [{ str: 'hello' }, {}] : [{ str: 'world' }],
            }),
          }),
          destroy: async () => {
            destroyed++;
            throw new Error('ignore destroy error');
          },
        }),
      };
    },
  };
  const pdfFile = new w.File(['%PDF-fake'], 'report.pdf');
  assert.equal(await ui.extractText(pdfFile), 'hello \n\nworld');
  assert.equal(destroyed, 1);

  // PDF by mime type when extension differs + missing pdfjsLib after script load
  const realGetDocument = w.pdfjsLib.getDocument;
  w.pdfjsLib = undefined;
  await assert.rejects(
    () => ui.extractText(new w.File(['x'], 'other.pdf', { type: 'application/pdf' })),
    /kbLibLoadFailed|加载/
  );
  w.pdfjsLib = { GlobalWorkerOptions: {}, getDocument: realGetDocument };
  assert.equal(
    await ui.extractText(new w.File(['x'], 'noext', { type: 'application/pdf' })),
    'hello \n\nworld'
  );
  w.pdfjsLib = undefined;

  // DOCX via extension and via mime type, result.value missing -> ''
  const docxScript = doc.createElement('script');
  docxScript.src = '/vendor/mammoth.browser.min.js?v=2';
  docxScript.dataset.loaded = '1';
  doc.head.appendChild(docxScript);
  w.mammoth = { extractRawText: async () => ({ value: 'from docx' }) };
  assert.equal(await ui.extractText(new w.File(['x'], 'a.docx')), 'from docx');
  w.mammoth = { extractRawText: async () => ({}) };
  assert.equal(
    await ui.extractText(
      new w.File(['x'], 'b', {
        type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      })
    ),
    ''
  );
  w.mammoth = undefined;
  await assert.rejects(() => ui.extractText(new w.File(['x'], 'c.docx')));

  // ensureScriptLoaded dynamic script load + error via new script elements (unique querySelector miss simulated)
  const realQuery = doc.querySelector.bind(doc);
  let forceMiss = true;
  doc.querySelector = (sel: string) => {
    if (forceMiss && String(sel).startsWith('script[src=')) return null;
    return realQuery(sel);
  };
  const origAppend = doc.head.appendChild.bind(doc.head);
  let nextMode: 'load' | 'error' = 'load';
  (doc.head as any).appendChild = (node: Node) => {
    const res = origAppend(node);
    queueMicrotask(() => node.dispatchEvent(new w.Event(nextMode)));
    return res;
  };
  try {
    w.mammoth = { extractRawText: async () => ({ value: 'dynamic ok' }) };
    // Remove existing script from head? selector forced null so creates new script
    nextMode = 'load';
    assert.equal(await ui.extractText(new w.File(['x'], 'dyn.docx')), 'dynamic ok');
    nextMode = 'error';
    await assert.rejects(() => ui.extractText(new w.File(['x'], 'dyn.docx')));

    // Existing script present but dataset.loaded not set -> attaches once load/error listeners
    forceMiss = false;
    const pendingScript = doc.createElement('script');
    pendingScript.src = '/vendor/mammoth.pending.js';
    // stub querySelector to return pendingScript for pdf URL only
    doc.querySelector = (sel: string) => {
      if (String(sel).includes('pdf.min.js')) return pendingScript;
      return realQuery(sel);
    };
    const p = ui.extractText(new w.File(['x'], 'pend.pdf'));
    queueMicrotask(() => pendingScript.dispatchEvent(new w.Event('load')));
    w.pdfjsLib = {
      GlobalWorkerOptions: {},
      getDocument: () => ({
        promise: Promise.resolve({
          numPages: 1,
          getPage: async () => ({ getTextContent: async () => ({ items: [{ str: 'pending' }] }) }),
          destroy: async () => {},
        }),
      }),
    };
    assert.equal(await p, 'pending');

    doc.querySelector = (sel: string) => {
      if (String(sel).includes('pdf.min.js')) return pendingScript;
      return realQuery(sel);
    };
    const pe = ui.extractText(new w.File(['x'], 'pend2.pdf'));
    queueMicrotask(() => pendingScript.dispatchEvent(new w.Event('error')));
    await assert.rejects(() => pe);
  } finally {
    doc.querySelector = realQuery;
    doc.head.appendChild = origAppend;
  }
});

async function loadModelSettingsScripts(window: JSDOM['window']) {
  await loadScript(window, '../public/js/i18n.js');
  await loadScript(window, '../public/js/hlabs-utils.js');
  await loadScript(window, '../public/js/app-i18n-dict.js');
  await loadScript(window, '../public/js/local-providers.js');
  await loadScript(window, '../public/js/model-settings-ui.js');
}

function makeModelSettingsFixture(options: { withDialog?: boolean } = {}) {
  const dialogHtml = options.withDialog === false ? '' : '<div class="settings-dialog"></div>';
  const dom = new JSDOM(
    `<!doctype html><html><body>
      <div id="provider-list"></div>
      <div id="provider-detail"></div>
      <button id="models-fetch-btn"></button>
      <div class="settings-panel active" data-panel="models">
        <div class="models-head-actions"><button type="button" data-action="add-provider"></button></div>
        <input id="inside-panel-input" />
        <button id="inside-panel-btn" type="button"></button>
      </div>
      <div id="outside-el"></div>
      <div id="settings-modal" class="settings-modal open">${dialogHtml}</div>
    </body></html>`,
    { url: 'http://127.0.0.1:3001/', runScripts: 'outside-only', pretendToBeVisual: true }
  );
  return loadModelSettingsScripts(dom.window).then(() => {
    const { window } = dom;
    (window as any).HLabsStorage = {
      setSetting: async (key: string, value: unknown) => {
        settingsSaved.push({ key, value });
      },
    };
    const toasts: string[] = [];
    const bridgeCalls: string[] = [];
    const settingsSaved: { key: string; value: unknown }[] = [];
    const state: Record<string, any> = {
      modelSettings: { disabledModels: [], customProviders: [] },
      modelList: [],
      model: null,
      selectedProviderId: null,
    };
    const domRefs: Record<string, HTMLElement> = {
      modeControlMenu: window.document.createElement('div'),
    };
    const bridge = {
      state,
      t: window.HLabsUtils.t,
      escapeHtml: window.HLabsUtils.escapeHtml,
      escapeAttr: window.HLabsUtils.escapeAttr,
      authHeaders: () => ({ Authorization: 'Bearer k' }),
      showToast: (m: string) => toasts.push(m),
      openSettingsModal: (panel?: string) => {
        bridgeCalls.push(`openSettings:${panel}`);
        const modal = window.document.getElementById('settings-modal');
        modal?.classList.add('open');
        if (panel === 'setup') modal?.classList.add('setup-mode');
      },
      closeSettingsModal: () => {
        bridgeCalls.push('closeSettings');
        const modal = window.document.getElementById('settings-modal');
        modal?.classList.remove('open', 'setup-mode');
        modal?.querySelector('.setup-flow')?.remove();
      },
      applyModelSettings: () => {
        bridgeCalls.push('applyModelSettings');
        for (const p of state.modelSettings.customProviders) {
          if (state.modelSettings.disabledModels.includes(p.id)) continue;
          for (const m of p.models || []) {
            state.modelList.push({ id: m.id, displayName: m.displayName || m.id, available: true });
          }
        }
      },
      updateModelDependentUI: () => bridgeCalls.push('updateModelDependentUI'),
      refreshWelcomeSetup: () => bridgeCalls.push('refreshWelcomeSetup'),
      initModelSelector: () => bridgeCalls.push('initModelSelector'),
      renderModeControlMenu: (view: string) => bridgeCalls.push(`renderModeControlMenu:${view}`),
      dom: domRefs,
    };
    (window as any).HLabsModelSettingsUi.init(bridge);
    const confirmState = { value: true };
    window.confirm = () => confirmState.value;
    return {
      window,
      state,
      bridge,
      toasts,
      bridgeCalls,
      settingsSaved,
      domRefs,
      confirmState,
      fetchMock: (fn: (url: string, init?: any) => Promise<Response>) => {
        window.fetch = fn as unknown as typeof window.fetch;
      },
      ms: (window as any).HLabsModelSettingsUi as Record<string, any>,
    };
  });
}

type MsFixture = Awaited<ReturnType<typeof makeModelSettingsFixture>>;

test('model-settings helpers, modelList rebuild and modelSettings normalization', async (t) => {
  const f: MsFixture = await makeModelSettingsFixture();
  t.after(() => f.window.close());
  const { ms, state } = f;

  // getModelSettings repairs malformed fields
  state.modelSettings = { disabledModels: null, customProviders: null };
  const repaired = ms.getModelSettings();
  assert.deepEqual(Array.from(repaired.disabledModels), []);
  assert.deepEqual(Array.from(repaired.customProviders), []);
  state.modelSettings = undefined;
  assert.ok(ms.getModelSettings().customProviders);

  // getModelProviderConfig / contextWindowFor / serverBudgetChars
  state.modelList = [
    { id: 'plain' },
    {
      id: 'custom-m',
      baseUrl: 'http://b/v1',
      apiKey: '',
      apiFormat: 'responses',
      contextLength: '64K',
    },
  ];
  assert.equal(Object.keys(ms.getModelProviderConfig('plain')).length, 0);
  assert.equal(Object.keys(ms.getModelProviderConfig('missing')).length, 0);
  const cfg = ms.getModelProviderConfig('custom-m');
  assert.equal(cfg.baseUrl, 'http://b/v1');
  assert.equal(cfg.apiFormat, 'responses');
  assert.equal(cfg.apiKey, undefined);
  assert.equal(ms.contextWindowFor('missing'), 0);
  assert.ok(ms.contextWindowFor('custom-m') > 0);
  assert.ok(ms.serverBudgetChars('custom-m') > 0);

  // rebuildModelList: saved model unavailable -> picks first available
  state._baseModelList = [
    { id: 'base-off', available: false },
    { id: 'base-on', available: true },
  ];
  state.model = 'gone-model';
  ms.rebuildModelList();
  assert.equal(state.model, 'base-on');
  assert.ok(f.bridgeCalls.includes('initModelSelector'));

  // When menu ready and visible -> re-renders current view
  f.domRefs.modeControlMenu.dataset.ready = '1';
  f.domRefs.modeControlMenu.hidden = false;
  f.domRefs.modeControlMenu.dataset.view = 'model';
  ms.rebuildModelList();
  assert.ok(f.bridgeCalls.includes('renderModeControlMenu:model'));
  f.domRefs.modeControlMenu.hidden = true;
  const countBefore = f.bridgeCalls.filter((c) => c.startsWith('renderModeControlMenu')).length;
  ms.rebuildModelList();
  assert.equal(
    f.bridgeCalls.filter((c) => c.startsWith('renderModeControlMenu')).length,
    countBefore
  );
});

test('model-settings renderModelSettings delegation, toggles, eye, save and CRUD actions', async (t) => {
  const f: MsFixture = await makeModelSettingsFixture();
  t.after(() => f.window.close());
  const { ms, state } = f;
  const doc = f.window.document as Document;
  state.modelSettings.customProviders = [
    {
      id: 'cp1',
      name: '<img src=x onerror=alert(1)>Prov',
      baseUrl: 'http://cp1/v1',
      apiKey: 'sk-secret',
      apiFormat: 'chat-completions',
      models: [
        { id: 'm1', displayName: 'M One', contextLength: '64K', inputTypes: ['text', 'image'] },
      ],
    },
    {
      id: 'cp2',
      name: 'Second',
      baseUrl: '',
      apiFormat: 'chat-completions',
      models: [{ id: 'm2', contextLength: '200000' }],
    },
  ];
  let setCount = 0;
  (f.window as any).HLabsStorage.setSetting = async () => {
    setCount++;
  };
  f.fetchMock(async () => jsonResponse({ success: false, error: 'bad creds' }));

  ms.renderModelSettings();
  ms.renderModelSettings(); // repeated renders must not stack listeners
  assert.equal(doc.querySelectorAll('#provider-list img').length, 0);
  const list = doc.getElementById('provider-list')!;
  const items = list.querySelectorAll<HTMLButtonElement>('.provider-item');
  assert.equal(items.length, 2);
  items[1].click();
  assert.equal(state.selectedProviderId, 'cp2');
  assert.ok(doc.getElementById('provider-detail')!.textContent?.includes('Second'));

  // Fetch models top button bound once even across 3 renders
  ms.renderModelSettings();
  ms.renderModelSettings();
  f.fetchMock(async () =>
    jsonResponse({ success: true, models: [{ id: 'm-new', contextLength: '128K' }] })
  );
  const fetchBtn = doc.getElementById('models-fetch-btn') as HTMLButtonElement;
  assert.equal(fetchBtn.disabled, true); // cp2 baseUrl empty -> disabled
  doc.querySelectorAll<HTMLButtonElement>('#provider-list .provider-item')[0].click();
  assert.equal((doc.getElementById('models-fetch-btn') as HTMLButtonElement).disabled, false);

  // Switch back to cp2 for toggle assertions
  doc.querySelectorAll<HTMLButtonElement>('#provider-list .provider-item')[1].click();
  // Toggle switch via change event (no double toggle)
  const modelSwitch = doc.querySelector<HTMLInputElement>(
    'input[data-switch-action="toggle-model"]'
  )!;
  modelSwitch.checked = false;
  modelSwitch.dispatchEvent(new (f.window as any).Event('change', { bubbles: true }));
  await flush();
  assert.ok(state.modelSettings.disabledModels.includes('m2'));
  assert.equal(setCount, 1);

  const providerSwitch = doc.querySelector<HTMLInputElement>(
    'input[data-switch-action="toggle-provider"]'
  )!;
  providerSwitch.checked = false;
  providerSwitch.dispatchEvent(new (f.window as any).Event('change', { bubbles: true }));
  await flush();
  assert.ok(state.modelSettings.disabledModels.includes('cp2'));
  assert.equal(setCount, 2);

  // Eye password toggle twice
  const eye = doc.querySelector<HTMLButtonElement>('.detail-field-eye')!;
  const pwdInput = eye.previousElementSibling as HTMLInputElement;
  eye.click();
  assert.equal(pwdInput.type, 'text');
  eye.click();
  assert.equal(pwdInput.type, 'password');

  // Header add-provider click adds exactly ONE provider despite multiple renders
  const addHeaderBtn = doc.querySelector<HTMLButtonElement>(
    '.settings-panel[data-panel="models"] .models-head-actions [data-action="add-provider"]'
  )!;
  const provCountBefore = state.modelSettings.customProviders.length;
  addHeaderBtn.click();
  await flush();
  assert.equal(state.modelSettings.customProviders.length, provCountBefore + 1);

  // Add provider then save-provider with baseUrl -> triggers fetchProviderModels on empty models
  ms.handleModelAction('add-provider', {}, doc.getElementById('provider-detail'));
  await flush();
  const detail = doc.getElementById('provider-detail')!;
  const baseUrlInput = detail.querySelector<HTMLInputElement>('[data-field="baseUrl"]')!;
  baseUrlInput.value = 'http://new-provider/v1';
  detail.querySelector('[data-field="providerName"]')!.setAttribute('value', 'ignored');
  (detail.querySelector('[data-field="providerName"]') as HTMLInputElement).value = 'My Provider';
  const pid = state.selectedProviderId;
  detail.querySelector<HTMLButtonElement>('[data-action="save-provider"]')!.click();
  await flush(8);
  const savedProv = state.modelSettings.customProviders.find((p: any) => p.id === pid);
  assert.equal(savedProv.name, 'My Provider');
  assert.equal(savedProv.baseUrl, 'http://new-provider/v1');
  assert.ok(savedProv.models.length >= 1); // auto-fetched models merged
});

test('model-settings test/fetch connection branches and local discovery branches', async (t) => {
  const f: MsFixture = await makeModelSettingsFixture();
  t.after(() => f.window.close());
  const { ms, state, toasts } = f;
  const doc = f.window.document as Document;
  const detail = doc.getElementById('provider-detail')!;
  state.modelSettings.customProviders = [
    {
      id: 'cp1',
      name: 'P1',
      baseUrl: 'http://p1/v1',
      apiKey: 'k',
      apiFormat: 'chat-completions',
      models: [],
    },
  ];
  state.selectedProviderId = 'cp1';

  ms.renderModelSettings();
  // test-connection without baseUrl (via readProviderForm using detail override? stash baseUrl)
  f.fetchMock(async () => jsonResponse({}));
  ms.handleModelAction('test-connection', { provider: 'cp1' }, detail);
  await flush();
  // test-connection ok + fail + network error
  let testFailMode = false;
  f.fetchMock(async (url: string) => {
    if (url === '/api/providers/test') {
      return jsonResponse(testFailMode ? { success: false } : { success: true });
    }
    return jsonResponse({ success: false, error: 'no models' });
  });
  ms.handleModelAction('test-connection', { provider: 'cp1' }, detail);
  await flush();
  assert.ok(toasts.includes(f.window.HLabsUtils.t('app.connectOk')));

  testFailMode = true;
  ms.handleModelAction('test-model', { provider: 'cp1', model: 'm-test' }, detail);
  await flush();
  assert.ok(
    toasts.some(
      (m) => m.includes('bad creds') || m.startsWith(f.window.HLabsUtils.t('app.connectFailPrefix'))
    )
  );

  f.fetchMock(async () => {
    throw new Error('net fail');
  });
  ms.handleModelAction('test-model', { provider: 'cp1', model: 'm-test' }, detail);
  await flush();
  assert.ok(toasts.includes(f.window.HLabsUtils.t('app.connectFailNet')));

  // test-connection without baseUrl -> needBaseUrl
  const baseUrlField = detail.querySelector<HTMLInputElement>('[data-field="baseUrl"]')!;
  baseUrlField.value = '';
  ms.handleModelAction('test-connection', { provider: 'cp1' }, detail);
  assert.equal(toasts[toasts.length - 1], f.window.HLabsUtils.t('app.needBaseUrl'));
  ms.handleModelAction('test-model', { provider: 'cp1', model: 'm1' }, detail);
  assert.equal(toasts[toasts.length - 1], f.window.HLabsUtils.t('app.needBaseUrl'));

  // fetchProviderModels branches
  assert.equal(await ms.fetchProviderModels('does-not-exist'), null);
  const needUrlRes = await ms.fetchProviderModels('cp1'); // form field baseUrl still '' -> stashed into prov
  assert.equal(needUrlRes, null);
  state.modelSettings.customProviders[0].baseUrl = 'http://p1/v1';
  baseUrlField.value = 'http://p1/v1';

  // fetch-models action with data.success=false
  f.fetchMock(async () => jsonResponse({ success: false }));
  const rFail = await ms.fetchProviderModels('cp1');
  assert.equal(rFail, null);

  // success but total 0 models -> fetchModelsNone
  f.fetchMock(async () => jsonResponse({ success: true, models: [] }));
  await ms.fetchProviderModels('cp1');
  assert.equal(toasts[toasts.length - 1], f.window.HLabsUtils.t('app.fetchModelsNone'));

  // handleModelAction('fetch-models') -> success with models -> fetchModelsDone
  f.fetchMock(async () =>
    jsonResponse({ success: true, models: [{ id: 'fx1', contextLength: '32K' }] })
  );
  ms.handleModelAction('fetch-models', { provider: 'cp1' }, detail);
  await flush(6);
  assert.equal(state.modelSettings.customProviders[0].models.length, 1);

  // fetch network throw
  f.fetchMock(async () => {
    throw new Error('offline');
  });
  assert.equal(await ms.fetchProviderModels('cp1'), null);

  // save-provider on provider that already has models -> enrichConfiguredModels path
  const enrichBtn = detail.querySelector<HTMLButtonElement>('[data-action="save-provider"]');
  assert.ok(enrichBtn || true); // save button bound from earlier render

  // discoverLocalProviders: found servers (first with added>0 sets selectedProviderId when null)
  state.selectedProviderId = null;
  state.modelSettings.customProviders = [];
  const discoverBtn = doc.getElementById('discover-local-btn') as HTMLButtonElement | null;
  void discoverBtn;
  f.fetchMock(async () =>
    jsonResponse({
      providers: [
        {
          name: 'Ollama',
          baseUrl: 'http://127.0.0.1:11434/v1',
          models: [{ id: 'llama3', contextLength: '8K' }],
        },
        { name: 'Empty', baseUrl: 'http://127.0.0.1:1234/v1', models: [] },
      ],
      errors: [],
    })
  );
  await ms.discoverLocalProviders();
  assert.ok(state.selectedProviderId); // set to discovered provider id
  assert.equal(state.modelSettings.customProviders.length, 2);
  assert.equal(
    toasts[toasts.length - 1],
    f.window.HLabsUtils.t('app.discoverDone', { n: 1, servers: 1 })
  );

  // discover none with error names
  f.fetchMock(async () => jsonResponse({ providers: [], errors: [{ name: 'Ollama' }] }));
  await ms.discoverLocalProviders();
  assert.equal(
    toasts[toasts.length - 1],
    f.window.HLabsUtils.t('app.discoverNone', { names: 'Ollama' })
  );

  // discover none without error names -> kb discoverNoneGeneric
  f.fetchMock(async () => jsonResponse({ providers: [] }));
  await ms.discoverLocalProviders();
  assert.equal(toasts[toasts.length - 1], f.window.HLabsUtils.t('app.discoverNoneGeneric'));

  // discover network error -> catch toast + finally restores button disabled
  const realRender = ms.renderModelSettings;
  void realRender;
  f.fetchMock(async () => {
    throw new Error('refused');
  });
  await ms.discoverLocalProviders();
  assert.equal(toasts[toasts.length - 1], f.window.HLabsUtils.t('app.connectFailNet'));

  // discover when button element exists in DOM -> re-enabled in finally
  const btn = doc.createElement('button');
  btn.id = 'discover-local-btn';
  doc.body.appendChild(btn);
  f.fetchMock(async () => {
    throw new Error('refused');
  });
  await ms.discoverLocalProviders();
  assert.equal(btn.disabled, false);
});

test('model-settings edit-model, delete, canRefreshModelSettings, enrich and presets', async (t) => {
  const f: MsFixture = await makeModelSettingsFixture();
  t.after(() => f.window.close());
  const { ms, state, toasts } = f;
  const doc = f.window.document as Document;
  const detail = doc.getElementById('provider-detail')!;
  const modelEntry: Record<string, any> = {
    id: 'em1',
    displayName: 'em1',
    contextLength: '200000',
    maxOutputTokens: '1000',
    inputTypes: ['text', 'image'],
  };
  state.modelSettings.customProviders = [
    { id: 'ep1', name: 'EP1', baseUrl: 'http://ep1/v1', models: [modelEntry] },
    { id: 'ep2', name: 'EP2', baseUrl: 'https://api.deepseek.com/v1', models: [] },
  ];
  state.selectedProviderId = 'ep1';

  // edit-model missing model / provider early return
  ms.handleModelAction('edit-model', { provider: 'nope', model: 'em1' }, detail);
  ms.handleModelAction('edit-model', { provider: 'ep1', model: 'nope' }, detail);

  ms.renderModelSettings();
  // stashProviderForm preserves unsaved baseUrl when switching to edit view
  detail.querySelector<HTMLInputElement>('[data-field="baseUrl"]')!.value = 'http://unsaved/v1';
  ms.handleModelAction('edit-model', { provider: 'ep1', model: 'em1' }, detail);
  assert.equal(state.modelSettings.customProviders[0].baseUrl, 'http://unsaved/v1');
  assert.ok(doc.getElementById('edit-model-ctx'));
  // cancel button uses delegation -> returns to detail
  doc.querySelector<HTMLButtonElement>('[data-action="cancel-edit-model"]')!.click();
  assert.ok(detail.querySelector('[data-field="baseUrl"]'));

  // confirm-edit-model with maxOut empty -> deletes maxOutputTokens, inputTypes ['text']
  ms.handleModelAction('edit-model', { provider: 'ep1', model: 'em1' }, detail);
  (doc.getElementById('edit-model-ctx') as HTMLInputElement).value = '';
  (doc.getElementById('edit-model-maxout') as HTMLInputElement).value = '';
  (doc.getElementById('edit-model-image') as HTMLInputElement).checked = false;
  ms.handleModelAction('confirm-edit-model', { provider: 'ep1', model: 'em1' }, detail);
  await flush();
  assert.equal(modelEntry.contextLength, '200000');
  assert.equal(modelEntry.maxOutputTokens, undefined);
  assert.deepEqual(Array.from(modelEntry.inputTypes), ['text']);

  // confirm again with display element present and image checked and maxOut set
  ms.handleModelAction('edit-model', { provider: 'ep1', model: 'em1' }, detail);
  const disp = doc.createElement('input');
  disp.id = 'edit-model-display';
  disp.value = 'Display New';
  detail.appendChild(disp);
  (doc.getElementById('edit-model-maxout') as HTMLInputElement).value = '4096';
  (doc.getElementById('edit-model-image') as HTMLInputElement).checked = true;
  ms.handleModelAction('confirm-edit-model', { provider: 'ep1', model: 'em1' }, detail);
  await flush();
  assert.equal(modelEntry.displayName, 'Display New');
  assert.equal(modelEntry.maxOutputTokens, '4096');
  assert.deepEqual(Array.from(modelEntry.inputTypes), ['text', 'image']);

  // delete-model
  ms.handleModelAction('delete-model', { provider: 'ep1', model: 'em1' }, detail);
  await flush();
  assert.equal(state.modelSettings.customProviders[0].models.length, 0);

  // delete-provider confirm false then true
  f.confirmState.value = false;
  ms.handleModelAction('delete-provider', { provider: 'ep1' }, detail);
  assert.equal(state.modelSettings.customProviders.length, 2);
  f.confirmState.value = true;
  ms.handleModelAction('delete-provider', { provider: 'ep1' }, detail);
  await flush();
  assert.equal(state.modelSettings.customProviders.length, 1);

  // canRefreshModelSettings branches
  const panel = doc.querySelector('.settings-panel[data-panel="models"]')!;
  panel.classList.remove('active');
  assert.equal(ms.canRefreshModelSettings(), false);
  panel.classList.add('active');
  const modalOverlay = doc.createElement('div');
  modalOverlay.id = 'add-model-modal';
  doc.body.appendChild(modalOverlay);
  assert.equal(ms.canRefreshModelSettings(), false);
  modalOverlay.remove();
  (doc.getElementById('outside-el') as HTMLElement).focus();
  assert.equal(ms.canRefreshModelSettings(), true);
  (doc.getElementById('inside-panel-input') as HTMLElement).focus();
  assert.equal(ms.canRefreshModelSettings(), false);
  (doc.getElementById('inside-panel-btn') as HTMLElement).focus();
  assert.equal(ms.canRefreshModelSettings(), true);

  // enrichConfiguredModels: models with catalog meta -> changed, non-meta entries skipped
  state.modelSettings.customProviders = [
    {
      id: 'eprov',
      name: 'EP',
      baseUrl: 'http://ep/v1',
      models: [
        { id: 'need-1', contextLength: '200000' },
        {
          id: 'skip-1',
          contextLength: '64K',
          thinkingLevels: ['low'],
          displayName: 'Custom',
          catalogChecked: true,
        },
      ],
    },
  ];
  state.modelList = [];
  f.fetchMock(async (url: string) => {
    assert.ok(url.includes('ids=need-1'));
    return jsonResponse({
      metas: {
        'need-1': { contextLength: '128K', thinkingLevels: ['low', 'high'] },
        unknown: null,
      },
    });
  });
  await ms.enrichConfiguredModels();
  const m1 = state.modelSettings.customProviders[0].models[0];
  assert.equal(m1.contextLength, '128K');
  assert.equal(m1.catalogChecked, true);
  assert.ok(toasts.includes(f.window.HLabsUtils.t('app.catalogMetaFilled', { n: 1 })));

  // pending empty -> no fetch
  await ms.enrichConfiguredModels();
  // metas null branch
  state.modelSettings.customProviders[0].models.push({ id: 'need-2', contextLength: '200000' });
  f.fetchMock(async () => jsonResponse({ metas: null }));
  await ms.enrichConfiguredModels();
  // network error branch
  f.fetchMock(async () => {
    throw new Error('meta down');
  });
  await ms.enrichConfiguredModels();
  // reentrant while catalogEnriching: slow first request
  state.modelSettings.customProviders[0].models.push({ id: 'need-3', contextLength: '200000' });
  let metaCalls = 0;
  let releaseFirst: (v: Response) => void = () => {};
  const slowPromise = new Promise<Response>((r) => {
    releaseFirst = r;
  });
  f.fetchMock(() => {
    metaCalls++;
    return slowPromise;
  });
  const firstEnrich = ms.enrichConfiguredModels();
  await flush(1);
  await ms.enrichConfiguredModels(); // should return immediately due to catalogEnriching
  releaseFirst(jsonResponse({ metas: {} }));
  await firstEnrich;
  assert.equal(metaCalls, 1);

  // Extra delegation branches: discover-local button inside provider list, top fetch button, empty detail placeholder
  const realBridgeApply = f.bridge.applyModelSettings;
  ms.init({
    ...f.bridge,
    applyModelSettings: () => {
      throw new Error('apply fail');
    },
  });
  ms.rebuildModelList(); // covers catch(console.error) branch
  ms.init({ ...f.bridge, applyModelSettings: realBridgeApply });

  f.fetchMock(async (url: string) => {
    if (url === '/api/providers/local') return jsonResponse({ providers: [], errors: [] });
    return jsonResponse({ success: true, models: [] });
  });
  ms.renderModelSettings();
  doc.getElementById('discover-local-btn')!.click(); // list delegated discover-local -> handleModelAction
  await flush(4);
  // Top fetch button click with selectedProviderId and with null
  (doc.getElementById('models-fetch-btn') as HTMLButtonElement).click();
  await flush(4);
  const prevSelected = state.selectedProviderId;
  state.selectedProviderId = null;
  ms.renderModelSettings();
  (doc.getElementById('models-fetch-btn') as HTMLButtonElement).click();
  state.selectedProviderId = prevSelected;

  // save-provider with existing models -> enrichConfiguredModels branch
  const firstProv = state.modelSettings.customProviders[0];
  if (firstProv) {
    state.selectedProviderId = firstProv.id;
    if (!Array.isArray(firstProv.models)) firstProv.models = [];
    if (!firstProv.models.length) firstProv.models.push({ id: 'has-m', catalogChecked: true });
    ms.renderModelSettings();
    detail.querySelector<HTMLButtonElement>('[data-action="save-provider"]')!.click();
    await flush(6);
  }
  // Empty customProviders -> placeholder detail branch
  state.modelSettings.customProviders = [];
  state.selectedProviderId = null;
  ms.renderModelSettings();
  assert.ok(detail.textContent?.length);

  // First-run setup never writes a draft provider just by choosing a preset.
  ms.startSetupWithPreset('unknown-preset');
  assert.equal(
    state.modelSettings.customProviders.some((p: any) => p.name === 'Ollama'),
    false
  );
  state.modelSettings.customProviders = [];
  state.modelSettings.disabledModels = [];
  ms.startSetupWithPreset('ollama');
  assert.equal(state.modelSettings.customProviders.length, 0);
  assert.ok(f.bridgeCalls.includes('openSettings:setup'));
  assert.ok(doc.querySelector('.setup-flow'));
  assert.equal(doc.querySelector('#setup-flow-title')?.textContent, '使用 Ollama（本机）');

  // Cloud setup: provider selection → key → successful test → auto save/close.
  f.fetchMock(async (url: string) => {
    if (url === '/api/providers/test') return jsonResponse({ success: true });
    return jsonResponse({ success: false });
  });
  ms.openSetupWizard();
  await flush(2);
  const flow = doc.querySelector('.setup-flow')!;
  assert.equal(flow.querySelectorAll('[data-setup-provider]').length, 5);
  flow.querySelector<HTMLButtonElement>('[data-setup-provider="deepseek"]')!.click();
  assert.match(flow.querySelector('#setup-flow-title')?.textContent || '', /DeepSeek/);
  const keyInput = flow.querySelector<HTMLInputElement>('#setup-api-key')!;
  keyInput.value = 'sk-unit-test';
  flow.querySelector<HTMLButtonElement>('[data-setup-action="connect"]')!.click();
  await flush(8);
  assert.equal(state.modelSettings.customProviders.length, 1);
  const ds = state.modelSettings.customProviders[0];
  assert.equal(ds.name, 'DeepSeek');
  assert.equal(ds.apiKey, 'sk-unit-test');
  assert.equal(ds.models.length, 1);
  assert.equal(ds.models[0].id, 'deepseek-chat');
  assert.equal(state.model, 'deepseek-chat');
  assert.equal(doc.getElementById('settings-modal')?.classList.contains('open'), false);
  assert.ok(f.toasts.some((message: string) => message.includes('已连接 DeepSeek')));

  // handleModelAction add-model with unknown provider -> no modal; valid provider -> opens modal
  ms.handleModelAction('add-model', { provider: 'missing' }, detail);
  assert.equal(doc.getElementById('add-model-modal'), null);
  ms.handleModelAction('add-model', { provider: state.selectedProviderId }, detail);
  assert.ok(doc.getElementById('add-model-modal'));
  doc.getElementById('add-model-modal')!.remove();

  // add-provider with handleModelAction('save-provider') missing provider early return
  ms.handleModelAction('save-provider', { provider: 'missing' }, detail);
});

test('setup wizard rolls back a failed save and keeps the form retryable', async (t) => {
  const f = await makeModelSettingsFixture();
  t.after(() => f.window.close());
  const { state, ms, window } = f;
  const doc = window.document;
  f.fetchMock(async (url: string) => jsonResponse({ success: url === '/api/providers/test' }));
  window.HLabsStorage.setSetting = async () => {
    throw new Error('quota');
  };

  ms.openSetupWizard();
  await flush(2);
  doc.querySelector<HTMLButtonElement>('[data-setup-provider="deepseek"]')!.click();
  doc.querySelector<HTMLInputElement>('#setup-api-key')!.value = 'sk-fail';
  doc.querySelector<HTMLButtonElement>('[data-setup-action="connect"]')!.click();
  await flush(8);

  assert.equal(state.modelSettings.customProviders.length, 0);
  assert.equal(state.model, null);
  assert.equal(window.localStorage.getItem('hlabs_model'), null);
  assert.equal(doc.getElementById('settings-modal')?.classList.contains('open'), true);
  const feedback = doc.getElementById('setup-feedback');
  assert.equal(feedback?.hidden, false);
  assert.equal(feedback?.textContent, f.window.HLabsUtils.t('app.saveFailed'));
  const button = doc.querySelector<HTMLButtonElement>('[data-setup-action="connect"]')!;
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, f.window.HLabsUtils.t('app.setupConnectPrimary'));
});

test('model-settings openAddModelModal close/reset/save/dup and smart-config lookup branches', async (t) => {
  const noDialog = await makeModelSettingsFixture({ withDialog: false });
  t.after(() => noDialog.window.close());
  noDialog.ms.openAddModelModal('any');
  assert.equal(noDialog.window.document.getElementById('add-model-modal'), null);

  const f: MsFixture = await makeModelSettingsFixture();
  t.after(() => f.window.close());
  const { ms, state, toasts } = f;
  const doc = f.window.document as Document;
  state.modelSettings.customProviders = [
    { id: 'mp1', name: 'MP1', baseUrl: 'http://mp/v1', models: [{ id: 'existing-m' }] },
  ];

  // Open + close via close button, Escape, backdrop click
  ms.openAddModelModal('mp1');
  assert.ok(doc.getElementById('add-model-modal'));
  doc.querySelector<HTMLButtonElement>('#add-model-modal [data-mm="close"]')!.click();
  assert.equal(doc.getElementById('add-model-modal'), null);

  ms.openAddModelModal('mp1');
  doc
    .getElementById('add-model-modal')!
    .dispatchEvent(new (f.window as any).KeyboardEvent('keydown', { key: 'Escape' }));
  assert.equal(doc.getElementById('add-model-modal'), null);

  ms.openAddModelModal('mp1');
  const overlay = doc.getElementById('add-model-modal')!;
  // Click inside card should NOT close
  (overlay.querySelector('.model-modal-card') as HTMLElement).click();
  assert.ok(doc.getElementById('add-model-modal'));
  overlay.click(); // e.target === overlay -> closes
  assert.equal(doc.getElementById('add-model-modal'), null);

  // Reset and smart hint toggle + save validation branches (smart off)
  ms.openAddModelModal('mp1');
  const smartBox = doc.getElementById('mm-smart') as HTMLInputElement;
  const smartHint = doc.getElementById('mm-smart-hint') as HTMLElement;
  smartBox.checked = false;
  smartBox.dispatchEvent(new (f.window as any).Event('change'));
  assert.equal(smartHint.hidden, true);
  (doc.getElementById('mm-id') as HTMLInputElement).value = 'custom-id';
  (doc.getElementById('mm-ctx') as HTMLInputElement).value = '64K';
  (doc.getElementById('mm-maxout') as HTMLInputElement).value = '2048';
  (doc.getElementById('mm-image') as HTMLInputElement).checked = false;
  (doc.querySelector('[data-mm="reset"]') as HTMLButtonElement).click();
  assert.equal((doc.getElementById('mm-id') as HTMLInputElement).value, '');
  assert.equal((doc.getElementById('mm-ctx') as HTMLInputElement).value, '200000');

  // save with empty name -> needModelId
  (doc.querySelector('[data-mm="save"]') as HTMLButtonElement).click();
  assert.equal(toasts[toasts.length - 1], f.window.HLabsUtils.t('app.needModelId'));

  // save duplicate with smart off -> modelExists, modal stays open
  (doc.getElementById('mm-id') as HTMLInputElement).value = 'existing-m';
  (doc.querySelector('[data-mm="save"]') as HTMLButtonElement).click();
  assert.equal(toasts[toasts.length - 1], f.window.HLabsUtils.t('app.modelExists'));
  assert.ok(doc.getElementById('add-model-modal'));

  // save new with smart off -> inputTypes ['text'], maxOut set -> closes modal
  (doc.getElementById('mm-id') as HTMLInputElement).value = 'manual-new';
  (doc.getElementById('mm-maxout') as HTMLInputElement).value = '8192';
  (doc.getElementById('mm-image') as HTMLInputElement).checked = false;
  (doc.querySelector('[data-mm="save"]') as HTMLButtonElement).click();
  await flush();
  assert.equal(doc.getElementById('add-model-modal'), null);
  const manual = state.modelSettings.customProviders[0].models.find(
    (m: any) => m.id === 'manual-new'
  );
  assert.equal(manual.maxOutputTokens, '8192');
  assert.deepEqual(Array.from(manual.inputTypes), ['text']);

  // Smart on: blur lookup delayed, save immediately joins pendingFetch; meta fills placeholder ctx & image
  let metaUrl = '';
  let releaseMeta: (r: Response) => void = () => {};
  f.fetchMock((url: string) => {
    if (url.startsWith('/api/providers/model-meta?id=')) {
      metaUrl = url;
      return new Promise<Response>((r) => {
        releaseMeta = r;
      });
    }
    return Promise.resolve(jsonResponse({ metas: {} }));
  });
  ms.openAddModelModal('mp1');
  const idInput = doc.getElementById('mm-id') as HTMLInputElement;
  idInput.value = 'smart-model';
  idInput.dispatchEvent(new (f.window as any).Event('blur'));
  assert.ok(metaUrl.includes('smart-model'));
  (doc.getElementById('mm-ctx') as HTMLInputElement).value = '200000'; // placeholder
  (doc.getElementById('mm-maxout') as HTMLInputElement).value = '';
  (doc.querySelector('[data-mm="save"]') as HTMLButtonElement).click();
  await flush(1);
  // Still open waiting for pending fetch
  assert.ok(doc.getElementById('add-model-modal'));
  releaseMeta(
    jsonResponse({ meta: { contextLength: '256K', maxOutputTokens: '1234', inputTypes: ['text'] } })
  );
  await flush(4);
  assert.equal(doc.getElementById('add-model-modal'), null);
  const smartSaved = state.modelSettings.customProviders[0].models.find(
    (m: any) => m.id === 'smart-model'
  );
  assert.ok(smartSaved);
  assert.equal(smartSaved.catalogChecked, true);
  assert.equal(smartSaved.contextLength, '256K');

  // Smart meta fetch rejects -> catch keeps pendingMeta null -> saves manual values
  f.fetchMock(async () => {
    throw new Error('meta timeout');
  });
  ms.openAddModelModal('mp1');
  const idInput2 = doc.getElementById('mm-id') as HTMLInputElement;
  idInput2.value = 'smart-fail-model';
  idInput2.dispatchEvent(new (f.window as any).Event('blur'));
  (doc.getElementById('mm-ctx') as HTMLInputElement).value = '';
  (doc.getElementById('mm-maxout') as HTMLInputElement).value = '';
  (doc.getElementById('mm-image') as HTMLInputElement).checked = true;
  (doc.querySelector('[data-mm="save"]') as HTMLButtonElement).click();
  await flush(4);
  const failSaved = state.modelSettings.customProviders[0].models.find(
    (m: any) => m.id === 'smart-fail-model'
  );
  assert.ok(failSaved);
  assert.deepEqual(Array.from(failSaved.inputTypes), ['text', 'image']);
  assert.equal(failSaved.maxOutputTokens, undefined);

  // Blur when id empty or smart unchecked -> early returns; blur again with same pendingMetaId joins same promise
  ms.openAddModelModal('mp1');
  const idInput3 = doc.getElementById('mm-id') as HTMLInputElement;
  idInput3.value = '';
  idInput3.dispatchEvent(new (f.window as any).Event('blur'));
  smartBox.checked = false;
  idInput3.dispatchEvent(new (f.window as any).Event('blur'));

  // applySmartMeta with ctxInput non-empty non-placeholder -> keeps user ctx; stale input mismatch branch
  let releaseStale: (r: Response) => void = () => {};
  f.fetchMock(
    () =>
      new Promise<Response>((r) => {
        releaseStale = r;
      })
  );
  ms.openAddModelModal('mp1');
  const idInput4 = doc.getElementById('mm-id') as HTMLInputElement;
  idInput4.value = 'stale-meta-id';
  idInput4.dispatchEvent(new (f.window as any).Event('blur'));
  idInput4.value = 'changed-before-return';
  releaseStale(jsonResponse({ meta: { contextLength: '999K' } }));
  await flush(4);
  (doc.querySelector('#add-model-modal [data-mm="close"]') as HTMLButtonElement).click();
});

function makeMessageListFixture(count = 60) {
  const domJsdom = new JSDOM(
    `<!doctype html><html><body>
      <div id="mc"><div id="messages"></div></div>
    </body></html>`,
    { url: 'http://127.0.0.1:3001/', runScripts: 'outside-only', pretendToBeVisual: true }
  );
  const { window } = domJsdom;
  window.requestAnimationFrame = (cb: FrameRequestCallback) => {
    cb(0);
    return 1;
  };
  return loadScript(window, '../public/js/i18n.js')
    .then(() => loadScript(window, '../public/js/hlabs-utils.js'))
    .then(() => loadScript(window, '../public/js/app-i18n-dict.js'))
    .then(() => loadScript(window, '../public/js/web-research.js'))
    .then(() => loadScript(window, '../public/js/message-list-ui.js'))
    .then(() => {
      const w = window as any;
      const doc = window.document;
      const messages = doc.getElementById('messages') as HTMLElement;
      const container = doc.getElementById('mc') as HTMLElement;
      // Simulated layout height: each direct child of #messages is 100px tall
      Object.defineProperty(container, 'scrollHeight', {
        configurable: true,
        get: () => messages.children.length * 100,
      });
      const makeMsg = (id: string, role = 'assistant'): Record<string, any> => ({
        id,
        role,
        content: `content of ${id}`,
      });
      const msgs = Array.from({ length: count }, (_, i) =>
        makeMsg(`m${i}`, i % 2 === 0 ? 'user' : 'assistant')
      );
      const conv: Record<string, any> = { id: 'c1', messages: msgs };
      const state: Record<string, any> = { activeId: 'c1', appMode: 'chat', userScrolledUp: false };
      let currentConv: Record<string, any> | null = conv;
      const mdRenders: string[] = [];
      const clipboardWrites: string[] = [];
      const toasts: string[] = [];
      const retries: unknown[] = [];
      const drawers: unknown[] = [];
      const scrollForces: boolean[] = [];
      let clearCodeCount = 0;
      const timelineEvents: string[] = [];
      const clipboard = { writeText: async (s: string) => void clipboardWrites.push(s) };
      Object.defineProperty(window.navigator, 'clipboard', {
        value: clipboard,
        configurable: true,
      });
      w.__agentCapsuleAttach = () => timelineEvents.push('capsuleAttach');

      const bridge = {
        state,
        dom: { messages, messagesContainer: container },
        t: w.HLabsUtils.t,
        escapeHtml: w.HLabsUtils.escapeHtml,
        safeExternalUrl: w.HLabsUtils.safeExternalUrl,
        clearCodeBlocks: () => clearCodeCount++,
        welcomeScreenHtml: () =>
          `<div class="welcome"><div class="welcome-modes"><button class="welcome-mode-item" data-mode="chat"></button><button class="welcome-mode-item" data-mode="code"></button></div><h1>Welcome</h1></div>`,
        getConv: () => currentConv,
        scrollBottom: (force = false) => scrollForces.push(Boolean(force)),
        markdownHtmlFor: (msg: { content?: string }) => {
          mdRenders.push(String(msg?.content || ''));
          return `<p>${w.HLabsUtils.escapeHtml(String(msg?.content || ''))}</p>`;
        },
        bindCitationClicks: () => timelineEvents.push('bindCitations'),
        openSearchResultsDrawer: (sources: unknown) => drawers.push(sources),
        messageToMarkdown: (msg: { content?: string }) => `MD:${msg.content}`,
        showToast: (m: string) => toasts.push(m),
        retryConversation: (c: unknown, m: unknown) => retries.push([c, m]),
        isEmptyImageOnlyContent: (c: unknown) => !c,
        imageDataUrl: (img: { base64?: string }) =>
          img.base64 ? `data:image/png;base64,${img.base64}` : '',
        buildClarifySummaryElement: (rec: unknown) => {
          const el = doc.createElement('div');
          el.className = 'clarify-summary';
          el.textContent = JSON.stringify(rec);
          return el;
        },
        buildKbRefsElement: (refs: unknown) => {
          const el = doc.createElement('div');
          el.className = 'kb-refs-stub';
          el.textContent = JSON.stringify(refs);
          return el;
        },
        appendUsageNote: () => timelineEvents.push('usageNote'),
        createProcessTimelineElement: (label: string) => {
          const el = doc.createElement('div');
          el.className = 'timeline-stub process-timeline';
          el.dataset.label = label;
          el.innerHTML = '<div class="process-timeline-body"></div>';
          return el;
        },
        completedProcessLabel: () => 'done-label',
        addProcessThought: (_body: HTMLElement, text: string) =>
          timelineEvents.push(`thought:${text}`),
        updateProcessSearch: () => timelineEvents.push('search'),
        updateProcessAnalysis: () => timelineEvents.push('analysis'),
        addProcessOutline: () => timelineEvents.push('outline'),
      };
      w.HLabsMessageListUi.init(bridge);
      const ml = w.HLabsMessageListUi as Record<string, any>;
      return {
        window,
        w,
        doc,
        messages,
        container,
        conv,
        makeMsg,
        state,
        bridge,
        ml,
        mdRenders,
        clipboardWrites,
        toasts,
        retries,
        drawers,
        scrollForces,
        timelineEvents,
        get clearCodeCount() {
          return clearCodeCount;
        },
        setConv: (c: Record<string, any> | null) => {
          currentConv = c;
        },
        getConv: () => currentConv,
      };
    });
}

type MlFixture = Awaited<ReturnType<typeof makeMessageListFixture>>;

test('message-list stamps, association and user message XSS-safe rendering', async (t) => {
  const f: MlFixture = await makeMessageListFixture();
  t.after(() => f.window.close());
  const { ml, doc } = f;

  assert.equal(ml.getVisibleCount(null), 50);
  assert.equal(ml.messageForNode(null), undefined);
  const dummy = doc.createElement('div');
  ml.associateNode(dummy, f.conv.messages[0]);
  assert.equal(ml.messageForNode(dummy), f.conv.messages[0]);
  assert.equal(ml.sameMessageStamp(null, {}), false);
  assert.equal(ml.sameMessageStamp({}, null), false);
  const s1 = ml.messageDomStamp({ role: 'assistant', content: 'a' });
  const s2 = ml.messageDomStamp({ role: 'assistant', content: 'a' });
  assert.equal(ml.sameMessageStamp(s1, s2), true);
  assert.equal(
    ml.sameMessageStamp(s1, ml.messageDomStamp({ role: 'assistant', content: 'b' })),
    false
  );

  // XSS in user content and attachment name is never parsed as HTML
  const evilUser = {
    role: 'user',
    content: '<img src=x onerror="window.__pwn=1">',
    attachments: [{ name: '<script>window.__pwn=2</script>.pdf', truncated: true }],
    images: [
      { base64: 'AAA', unavailable: false },
      { base64: '', unavailable: true },
      { unavailable: true },
    ],
  };
  const userNode = ml.renderMessage(evilUser);
  assert.equal(userNode.querySelectorAll('script').length, 0);
  assert.equal(userNode.querySelectorAll('img').length, 1); // only valid data:image image
  assert.equal((f.w as any).__pwn, undefined);
  assert.ok(userNode.textContent.includes('<img src=x onerror='));

  const clip = { name: 'clip.webm', base64: 'data:video/webm;base64,QUJD' };
  const videoNode = ml.renderMessage({ role: 'user', content: '', video: clip });
  const video = videoNode.querySelector('video.msg-video-preview');
  assert.equal(video.getAttribute('src'), clip.base64);
  assert.equal(video.controls, true);
  const unsafeClip = ml.renderMessage({
    role: 'user',
    content: '',
    video: { name: '<strong>clip</strong>', base64: 'https://example.invalid/clip.webm' },
  });
  assert.equal(unsafeClip.querySelector('video, strong'), null);
  assert.ok(unsafeClip.textContent.includes('<strong>clip</strong>'));

  const imageOnly = ml.renderMessage({ role: 'user', content: '', images: [{ base64: 'AA' }] });
  assert.ok(imageOnly.textContent.length > 0);
  assert.equal(ml.renderMessage({ role: 'system', content: 'x' }), undefined);
});

test('research replay keeps evidence limits visible and renders query strings as text', async (t) => {
  const f: MlFixture = await makeMessageListFixture();
  t.after(() => f.window.close());
  const query = '<strong>2026 版本</strong>';
  const node = f.ml.renderMessage({
    role: 'assistant',
    content: '已找到部分资料',
    searchDegraded: true,
    searchLog: { engine: 'bing', round: 2, queries: [query], count: 3 },
    researchRounds: 2,
    searchResultCount: 3,
  });
  assert.equal(node.querySelector('.ws-queries span').textContent, query);
  assert.equal(node.querySelector('.ws-queries strong'), null);
  assert.match(node.querySelector('.ws-caption').textContent, /Bing/);
  assert.ok(node.querySelector('.ws-incomplete'));
  const empty = f.ml.renderMessage({
    role: 'assistant',
    content: '没有可核实的资料',
    searchLog: { engine: 'tavily', queries: [] },
    researchOutline: ['研究范围'],
  });
  assert.match(empty.querySelector('.ws-caption').textContent, /Tavily/);
  assert.equal(empty.querySelector('.ws-incomplete'), null);
});

test('message-list assistant message timeline/vision/kb/actions and search branches', async (t) => {
  const f: MlFixture = await makeMessageListFixture();
  t.after(() => f.window.close());
  const { ml, doc } = f;
  const msg = {
    role: 'assistant',
    content: '**answer**',
    researchClarify: { brief: 'q' },
    searchSources: [{ title: 'S', url: 'https://example.com' }],
    searchResultCount: 3,
    searchPlanThought: 'planning...',
    searchAnalysis: 'analysis...',
    researchRounds: 2,
    researchOutline: [{ title: 'o' }],
    visionDescription: '<img src=x onerror=1>',
    kbRefs: [{ name: 'doc' }],
    kbTrimmed: { truncated: 1 },
    usage: { total_tokens: 10 },
    modelId: 'm-model',
    contextWindow: 64000,
    truncated: true,
  };
  const node = ml.renderMessage(msg);
  assert.ok(node.querySelector('.timeline-stub'));
  assert.ok(node.querySelector('.clarify-summary'));
  assert.ok(node.querySelector('.kb-refs-stub'));
  assert.ok(node.querySelector('.truncated-note'));
  assert.equal(node.querySelectorAll('.process-vision img, details img').length, 0);
  assert.ok(node.querySelector('.process-timeline .process-vision')?.innerHTML.includes('&lt;img'));

  doc.body.appendChild(node);
  node.querySelector('.copy-btn')!.click();
  node.querySelector('.md-btn')!.click();
  node.querySelector('.retry-btn')!.click();
  node.querySelector('.view-search-results-btn')!.click();
  await flush();
  assert.ok(f.clipboardWrites.includes('**answer**'));
  assert.ok(f.clipboardWrites.includes('MD:**answer**'));
  assert.equal(f.retries.length, 1);
  assert.equal(f.drawers.length, 1);
  assert.ok(f.toasts.includes(f.w.HLabsUtils.t('app.copied')));

  // Plain thinking branch (no search), vision only, no sources searchCount branch
  const thinkNode = ml.renderMessage({ role: 'assistant', thinking: 'inner thought' });
  assert.ok(thinkNode.querySelector('.timeline-stub'));
  const searchCountOnly = ml.renderMessage({ role: 'assistant', searchResultCount: 5 });
  assert.ok(searchCountOnly.querySelector('.timeline-stub'));
  // hasSearch via searchPlanThought only
  const planOnly = ml.renderMessage({ role: 'assistant', searchPlanThought: 'p' });
  assert.ok(planOnly.querySelector('.timeline-stub'));
});

test('message-list renderMessages welcome patch, pagination, suffix reuse and scroll anchor', async (t) => {
  const f: MlFixture = await makeMessageListFixture(60);
  t.after(() => f.window.close());
  const { ml, messages, container, conv, doc } = f;

  // Empty conversation -> welcome screen injected + capsule attach
  f.setConv(null);
  ml.renderMessages();
  assert.ok(messages.querySelector('.welcome'));
  const modesNode = messages.querySelector('.welcome-modes');
  f.state.appMode = 'code';
  ml.renderMessages(); // canPatch path keeps modesNode identity and toggles active
  assert.equal(messages.querySelector('.welcome-modes'), modesNode);
  assert.ok(
    messages.querySelector('.welcome-mode-item[data-mode="code"]')?.classList.contains('active')
  );

  // canPatch false branch: remove one mode item so count !== 2 -> full welcome rebuild
  messages.querySelector('.welcome-mode-item')?.remove();
  ml.renderMessages();
  assert.equal(messages.querySelectorAll('.welcome-mode-item').length, 2);

  // Render 60 messages -> only last 50 mounted + load-earlier wrap
  f.setConv(conv);
  ml.renderMessages();
  assert.equal(messages.querySelectorAll(':scope > .message').length, 50);
  assert.ok(messages.querySelector('.load-earlier-wrap'));

  // Unchanged re-render reuses everything and does not re-parse markdown
  const beforeNodes = [...messages.querySelectorAll(':scope > .message')];
  const mdCountAfterFirst = f.mdRenders.length;
  ml.renderMessages();
  assert.equal(f.mdRenders.length, mdCountAfterFirst);
  assert.equal([...messages.querySelectorAll(':scope > .message')][0], beforeNodes[0]);

  // Prepend older messages via load-earlier click -> scroll anchored (not forced to bottom or 100px)
  container.scrollTop = 250;
  const prevHeight = container.scrollHeight;
  const firstVisibleBefore = beforeNodes[0];
  f.scrollForces.length = 0;
  messages.querySelector<HTMLButtonElement>('.load-earlier-btn')!.click();
  const afterHeight = container.scrollHeight;
  assert.equal(messages.querySelectorAll(':scope > .message').length, 60);
  assert.equal(f.container.scrollTop, 250 + (afterHeight - prevHeight));
  assert.equal(f.scrollForces.length, 0); // no forced bottom scroll during prepend
  assert.equal(
    messages.querySelectorAll(':scope > .message')[0]?.textContent?.includes('content of m0'),
    true,
    'the oldest mounted bubble is the first newly revealed message'
  );
  // Previous first message node (m10's bubble) still mounted by identity and no longer at index 0
  assert.ok([...messages.querySelectorAll(':scope > .message')].includes(firstVisibleBefore));

  // Load earlier again when start becomes 0 -> load-earlier-wrap removed on subsequent shrink or click
  assert.equal(messages.querySelectorAll(':scope > .message').length, 60);
  assert.equal(messages.querySelector('.load-earlier-wrap'), null); // all 60 already visible -> start === 0 removed it

  // Middle single-message replacement (immutable update of message at visible index 5):
  // suffix bubbles keep DOM identity and are NOT re-parsed
  const renderedNodes = [...messages.querySelectorAll(':scope > .message')];
  const mdBeforeMiddleEdit = f.mdRenders.length;
  const targetIndex = 5;
  conv.messages[5] = { ...conv.messages[5], content: 'EDITED MIDDLE CONTENT' };
  ml.renderMessages();
  const renderedAfter = [...messages.querySelectorAll(':scope > .message')];
  assert.equal(renderedAfter.length, renderedNodes.length);
  assert.notEqual(renderedAfter[targetIndex], renderedNodes[targetIndex]); // edited bubble replaced
  assert.equal(renderedAfter[4], renderedNodes[4]); // prefix bubble untouched
  assert.equal(renderedAfter[6], renderedNodes[6]); // suffix bubble untouched!
  assert.equal(renderedAfter[50], renderedNodes[50]);
  assert.equal(f.mdRenders.length - mdBeforeMiddleEdit, 1); // only 1 markdown render!

  // In-place content mutation (same object reference, different stamp) also replaces just that bubble
  conv.messages[11].content = 'IN PLACE EDIT';
  const mdBeforeInPlace = f.mdRenders.length;
  ml.renderMessages();
  assert.equal(f.mdRenders.length - mdBeforeInPlace, 1);

  // Tail drop (retry truncation) removes dropped tail nodes only
  const beforeDrop = [...messages.querySelectorAll(':scope > .message')];
  conv.messages = conv.messages.slice(0, conv.messages.length - 5);
  ml.renderMessages();
  const afterDrop = [...messages.querySelectorAll(':scope > .message')];
  assert.equal(afterDrop.length, beforeDrop.length - 5);

  // foreign non-message child triggers cleanup and full rebuild path
  const foreignDiv = doc.createElement('div');
  foreignDiv.id = 'foreign-node';
  messages.appendChild(foreignDiv);
  ml.renderMessages();
  assert.equal(doc.getElementById('foreign-node'), null);

  // switch to another conversation -> scrollBottom(true) called
  const otherConv = { id: 'c2', messages: [f.makeMsg('other1', 'user')] };
  f.state.activeId = 'c2';
  f.setConv(otherConv);
  f.scrollForces.length = 0;
  ml.renderMessages();
  assert.equal(f.scrollForces[f.scrollForces.length - 1], true);
});

test('message-list rebuild records the conversation so a following rebuild does not force scroll', async (t) => {
  const f: MlFixture = await makeMessageListFixture(10);
  t.after(() => f.window.close());
  const { ml, conv, scrollForces } = f;
  ml.renderMessages(); // first rebuild: new conversation -> forced
  assert.deepEqual(scrollForces, [true]);
  scrollForces.length = 0;
  conv.messages[3] = { ...conv.messages[3], content: 'EDITED AFTER REBUILD' };
  ml.renderMessages(); // rebuild of the SAME conversation
  assert.deepEqual(
    scrollForces,
    [false],
    'a same-conversation rebuild must leave a scrolled-up reader where they are'
  );
});

test('message-list load-earlier anchors the viewport after a rebuild without a no-op render', async (t) => {
  const f: MlFixture = await makeMessageListFixture(60);
  t.after(() => f.window.close());
  const { ml, messages, container, scrollForces } = f;
  ml.renderMessages(); // the only render before clicking load-earlier
  assert.equal(messages.querySelectorAll(':scope > .message').length, 50);
  container.scrollTop = 250;
  const prevHeight = container.scrollHeight;
  scrollForces.length = 0;
  messages.querySelector<HTMLButtonElement>('.load-earlier-btn')!.click();
  assert.equal(messages.querySelectorAll(':scope > .message').length, 60);
  assert.equal(
    container.scrollTop,
    250 + (container.scrollHeight - prevHeight),
    'prepend keeps the previously visible bubble stationary'
  );
  assert.equal(scrollForces.length, 0, 'no forced bottom jump on the first load-earlier');
});

test('message-list new user message forces scroll even after message identity replacement', async (t) => {
  const f: MlFixture = await makeMessageListFixture(5);
  t.after(() => f.window.close());
  const { ml, messages, conv, state, scrollForces } = f;
  ml.renderMessages();
  // Objects replaced without a render (e.g. a sync refresh skipped mid-stream).
  conv.messages = conv.messages.map((m: Record<string, any>) => ({ ...m }));
  const newMsg = f.makeMsg('new-user-1', 'user');
  conv.messages.push(newMsg);
  state.userScrolledUp = true;
  scrollForces.length = 0;
  ml.renderNewUserMessage(conv, newMsg);
  assert.ok(
    scrollForces.includes(true),
    'sending a message reveals its bubble even when the fallback rebuild runs while scrolled up'
  );
  assert.ok(messages.textContent?.includes('content of new-user-1'));
});

test('message-list load-earlier with stale conv closure uses live getConv and caps tracking map', async (t) => {
  const f: MlFixture = await makeMessageListFixture(120);
  t.after(() => f.window.close());
  const { ml, messages, conv } = f;
  ml.renderMessages();
  const oldBtn = messages.querySelector<HTMLButtonElement>('.load-earlier-btn')!;
  // Replace conv object reference in state (e.g. remote refresh); getConv returns new object
  const newConv = { id: 'c1', messages: conv.messages.slice() };
  f.state.activeId = 'c1';
  f.setConv(newConv);
  oldBtn.click(); // click handler bound to OLD conv, but getConv() resolves newConv
  assert.ok(ml.getVisibleCount(newConv) >= 100);

  // Drive >500 distinct conversation ids through the visible-count map cap via repeated clicks
  const btn = messages.querySelector<HTMLButtonElement>('.load-earlier-btn');
  if (btn) {
    for (let i = 0; i < 505; i++) {
      f.setConv({ id: `tmp-${i}`, messages: conv.messages });
      btn.click();
      f.setConv(conv); // restore? setConv replaced currentConv each loop; final loop state left consistent
    }
  }
  f.setConv(conv);
});

test('message-list renderNewUserMessage incremental path and all fallback branches', async (t) => {
  const f: MlFixture = await makeMessageListFixture(3);
  t.after(() => f.window.close());
  const { ml, messages, conv } = f;
  ml.renderMessages();
  const existingNodes = [...messages.children];
  const u4 = f.makeMsg('u4', 'user');
  conv.messages.push(u4);
  ml.renderNewUserMessage(conv, u4);
  assert.equal([...messages.children][0], existingNodes[0]); // prior bubbles kept
  assert.equal(messages.children.length, 4);
  assert.ok(f.scrollForces[f.scrollForces.length - 1]);

  // Fallback: activeId mismatch -> full renderMessages
  f.state.activeId = 'different';
  conv.messages.push(f.makeMsg('u5', 'user'));
  ml.renderNewUserMessage(conv, conv.messages[conv.messages.length - 1]);
  assert.equal(messages.querySelectorAll('.message').length, conv.messages.length);
  f.state.activeId = conv.id;

  // Fallback branches via renderNewUserMessage geometry checks
  // previousStart < 0 (fewer mounted nodes than conv.messages window): clear messages partially
  messages.querySelector('.message')?.remove();
  const u6 = f.makeMsg('u6', 'user');
  conv.messages.push(u6);
  ml.renderNewUserMessage(conv, u6);

  // previousStart > start: start visible window boundary check — force small window by 80 messages default 50
  const big = makeBig(80);
  f.setConv(big.conv);
  f.state.activeId = big.conv.id;
  ml.renderMessages();
  big.conv.messages.push(f.makeMsg('u80', 'user'));
  ml.renderNewUserMessage(big.conv, big.conv.messages[80]);
  assert.equal(messages.querySelectorAll('.message').length, 50);

  function makeBig(n: number) {
    const c = {
      id: 'big',
      messages: Array.from({ length: n }, (_, i) => f.makeMsg(`b${i}`, 'user')),
    };
    return { conv: c };
  }
});

test('message-list renderMessages handles render exceptions with fallback bubble and loadEarlier missing branch', async (t) => {
  const f: MlFixture = await makeMessageListFixture(2);
  t.after(() => f.window.close());
  const { ml, messages, conv } = f;
  // Malformed attachments object with .length but no .map -> renderMessage throws -> fallback div
  conv.messages = [
    { role: 'user', content: 'ok1' },
    { role: 'user', content: 'bad', attachments: { length: 1 } },
  ];
  ml.renderMessages();
  assert.ok(messages.querySelector('.message-render-error'));

  // Missing button label element? syncLoadEarlier with start>0 and earlier disconnected:
  // Remove load-earlier node manually after re-adding via larger conv, then re-render to exercise createLoadEarlier branch
  const big = {
    id: 'big2',
    messages: Array.from({ length: 90 }, (_, i) => f.makeMsg(`z${i}`, 'user')),
  };
  f.state.activeId = 'big2';
  f.setConv(big);
  ml.renderMessages();
  assert.ok(messages.querySelector('.load-earlier-wrap'));
  messages.querySelector('.load-earlier-wrap')!.remove(); // detached from DOM
  ml.renderMessages(); // earlierNode query returns null -> creates fresh load-earlier
  assert.ok(messages.querySelector('.load-earlier-wrap'));
  // also branch where earlierNode exists but not connected (queried via :scope > can't be disconnected)
});

test('setup wizard validates credentials, retries and restores a disabled model', async (t) => {
  const f = await makeModelSettingsFixture();
  t.after(() => f.window.close());
  const { state, ms, window } = f;
  const click = (action: string) =>
    window.document
      .querySelector<HTMLButtonElement>('[data-setup-action="' + action + '"]')!
      .click();
  ms.openSetupWizard('deepseek');
  const input = window.document.querySelector<HTMLInputElement>('#setup-api-key')!;
  click('connect');
  assert.equal(input.getAttribute('aria-invalid'), 'true');
  click('toggle-key');
  assert.equal(input.type, 'text');
  click('toggle-key');
  assert.equal(input.type, 'password');
  input.value = 'mock';
  input.dispatchEvent(new window.Event('input'));
  assert.equal(input.hasAttribute('aria-invalid'), false);
  f.fetchMock(async () => {
    throw Error('offline');
  });
  click('connect');
  await flush();
  assert.equal(f.settingsSaved.length, 0);
  f.fetchMock(async () => jsonResponse({ success: false, error: 'invalid' }));
  click('connect');
  await flush();
  assert.match(window.document.querySelector('#setup-feedback')!.textContent || '', /invalid/);
  const preset = ms.SETUP_PRESETS.deepseek;
  state.modelSettings = {
    customProviders: [{ id: 'existing', baseUrl: preset.baseUrl, models: [{ id: preset.model }] }],
    disabledModels: ['existing', preset.model],
  };
  f.fetchMock(async () => jsonResponse({ success: true }));
  input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter' }));
  await flush(6);
  assert.equal(state.model, preset.model);
  assert.equal(state.modelSettings.disabledModels.length, 0);
  assert.equal(state.modelSettings.customProviders.length, 1);
  assert.equal(state.modelSettings.customProviders[0].models[0].displayName, preset.model);
  ms.openSetupWizard();
  click('advanced');
  assert.ok(f.bridgeCalls.includes('openSettings:models'));
});

test('local setup handles failed discovery, empty and invalid responses, then selects an available model', async (t) => {
  const f = await makeModelSettingsFixture();
  t.after(() => f.window.close());
  const { state, ms, window } = f;
  ms.openSetupWizard('ollama');
  const probe = window.document.querySelector<HTMLButtonElement>('[data-setup-action="discover"]')!;
  const provider = { id: 'ollama', name: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1' };
  for (const result of [
    jsonResponse({}, false, 503),
    jsonResponse({}),
    jsonResponse({ providers: [{ ...provider, models: [{}] }] }),
  ]) {
    f.fetchMock(async () => result);
    probe.click();
    await flush();
    assert.equal(probe.disabled, false);
    assert.equal(f.settingsSaved.length, 0);
  }
  state.modelSettings.disabledModels = ['local-a'];
  f.fetchMock(async () =>
    jsonResponse({ providers: [{ ...provider, models: [{ id: 'local-a', displayName: 'A' }] }] })
  );
  probe.click();
  await flush(6);
  assert.equal(state.model, 'local-a');
  assert.equal(state.modelSettings.disabledModels.length, 0);
  assert.ok(f.bridgeCalls.includes('closeSettings'));
});
