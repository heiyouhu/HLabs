/* HLabs Model & provider settings UI — extracted from app.js.
 * Classic script exposing window.HLabsModelSettingsUi. Bridge context is
 * supplied once via init(ctx) from app.js; load before app.js. */
(function () {
  'use strict';

  let state;
  let t;
  let escapeHtml;
  let escapeAttr;
  let authHeaders;
  let showToast;
  let openSettingsModal;
  let closeSettingsModal;
  let applyModelSettings;
  let updateModelDependentUI;
  let refreshWelcomeSetup;
  let initModelSelector;
  let renderModeControlMenu;
  let dom;

  function init(bridge) {
    ({
      state,
      t,
      escapeHtml,
      escapeAttr,
      authHeaders,
      showToast,
      openSettingsModal,
      closeSettingsModal,
      applyModelSettings,
      updateModelDependentUI,
      refreshWelcomeSetup,
      initModelSelector,
      renderModeControlMenu,
      dom,
    } = bridge);
  }

  /** First-run provider presets: click → provider pre-filled → user pastes key. */
  const SETUP_PRESETS = {
    deepseek: {
      kind: 'cloud',
      name: 'DeepSeek',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
      ctx: '64K',
    },
    openai: {
      kind: 'cloud',
      name: 'OpenAI',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      ctx: '128K',
    },
    siliconflow: {
      kind: 'cloud',
      name: 'SiliconFlow',
      baseUrl: 'https://api.siliconflow.cn/v1',
      model: 'deepseek-ai/DeepSeek-V3',
      ctx: '96K',
    },
    ollama: {
      kind: 'local',
      name: 'Ollama（本机）',
      baseUrl: 'http://127.0.0.1:11434/v1',
      model: '',
      ctx: '32K',
    },
    lmstudio: {
      kind: 'local',
      name: 'LM Studio（本机）',
      baseUrl: 'http://127.0.0.1:1234/v1',
      model: '',
      ctx: '32K',
    },
  };

  function startSetupWithPreset(key) {
    if (!SETUP_PRESETS[key]) return;
    openSetupWizard(key);
  }

  /**
   * First-run connection flow. It deliberately owns only the decisions needed
   * to reach a working composer: provider → credential / local probe → save.
   * The provider record is written only after a successful connection test (or
   * local discovery), never merely because a preset tile was clicked.
   */
  function openSetupWizard(initialKey) {
    const modal = document.getElementById('settings-modal');
    const dialog = modal?.querySelector('.settings-dialog');
    if (!modal || !dialog) return;
    if (modal.classList.contains('open')) closeSettingsModal();
    openSettingsModal('setup');
    if (!modal.classList.contains('setup-mode')) return;

    const flow = document.createElement('div');
    flow.className = 'setup-flow';
    flow.id = 'setup-flow';
    flow.setAttribute('role', 'group');
    flow.setAttribute('aria-labelledby', 'setup-flow-title');
    dialog.appendChild(flow);

    let attempt = 0;
    let busy = false;

    const escape = (value) => escapeHtml(String(value ?? ''));
    const stepsHtml = (active) => `
      <div class="setup-flow-steps" aria-hidden="true">
        <span class="setup-step${active === 1 ? ' is-active' : ' is-done'}">1 ${t('app.setupStepPick')}</span>
        <span class="setup-step${active === 2 ? ' is-active' : ''}">2 ${t('app.setupStepConnect')}</span>
      </div>`;
    const feedback = () => flow.querySelector('#setup-feedback');
    const showError = (message) => {
      const box = feedback();
      if (!box) return;
      box.textContent = message;
      box.hidden = !message;
    };
    const setBusy = (button, label) => {
      busy = Boolean(button);
      if (!button) return;
      button.disabled = true;
      button.textContent = label;
    };

    function renderProviders() {
      attempt += 1;
      busy = false;
      const cloud = Object.entries(SETUP_PRESETS).filter(([, preset]) => preset.kind === 'cloud');
      const local = Object.entries(SETUP_PRESETS).filter(([, preset]) => preset.kind === 'local');
      const providerButton = ([key, preset]) => `
        <button type="button" class="setup-provider" data-setup-provider="${escape(key)}">
          <span class="setup-provider-mark" aria-hidden="true">${escape(preset.name.slice(0, 1))}</span>
          <span class="setup-provider-copy">
            <strong>${escape(preset.name)}</strong>
            <small>${t(preset.kind === 'cloud' ? 'app.setupCloudMeta' : 'app.setupLocalMeta')}</small>
          </span>
          <span class="setup-provider-chevron" aria-hidden="true">›</span>
        </button>`;
      flow.innerHTML = `
        <header class="setup-flow-head">
          ${stepsHtml(1)}
          <h2 id="setup-flow-title">${t('app.setupChooseTitle')}</h2>
          <p>${t('app.setupChooseHint')}</p>
        </header>
        <div class="setup-flow-content">
          <div class="setup-provider-section">
            <div class="setup-group-label">${t('app.setupCloudGroup')}</div>
            <div class="setup-provider-grid">${cloud.map(providerButton).join('')}</div>
          </div>
          <div class="setup-provider-section">
            <div class="setup-group-label">${t('app.setupLocalGroup')}</div>
            <div class="setup-provider-grid">${local.map(providerButton).join('')}</div>
          </div>
        </div>
        <footer class="setup-flow-foot">
          <button type="button" class="setup-link" data-setup-action="advanced">
            ${t('app.setupAdvanced')}
          </button>
        </footer>`;
      flow.querySelectorAll('[data-setup-provider]').forEach((button) => {
        button.addEventListener('click', () => {
          const key = button.dataset.setupProvider;
          const preset = SETUP_PRESETS[key];
          if (!preset) return;
          if (preset.kind === 'local') renderLocalStep(key);
          else renderCloudStep(key);
        });
      });
      flow.querySelector('[data-setup-action="advanced"]')?.addEventListener('click', () => {
        closeSettingsModal();
        openSettingsModal('models');
      });
      flow.querySelector('[data-setup-provider]')?.focus();
    }

    function renderCloudStep(key) {
      const preset = SETUP_PRESETS[key];
      attempt += 1;
      busy = false;
      flow.innerHTML = `
        <header class="setup-flow-head">
          ${stepsHtml(2)}
          <h2 id="setup-flow-title">${t('app.setupKeyTitle', { name: preset.name })}</h2>
          <p>${t('app.setupKeyHint')}</p>
        </header>
        <div class="setup-flow-content">
          <div class="setup-connection-card">
            <span class="setup-provider-mark" aria-hidden="true">${escape(preset.name.slice(0, 1))}</span>
            <div>
              <strong>${escape(preset.name)}</strong>
              <small>${escape(preset.model)}</small>
            </div>
          </div>
          <label class="setup-field" for="setup-api-key">
            <span>${t('app.setupApiKeyLabel')}</span>
            <span class="setup-key-field">
              <input id="setup-api-key" type="password" autocomplete="off" spellcheck="false" autocapitalize="off" placeholder="${escape(t('app.setupApiKeyPlaceholder'))}" />
              <button type="button" class="setup-eye" data-setup-action="toggle-key" aria-label="${escape(t('app.showHide'))}">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
              </button>
            </span>
          </label>
          <p id="setup-feedback" class="setup-feedback" role="alert" hidden></p>
        </div>
        <div class="setup-flow-actions">
          <button type="button" class="secondary" data-setup-action="back">${t('app.setupBack')}</button>
          <button type="button" class="primary" data-setup-action="connect">${t('app.setupConnectPrimary')}</button>
        </div>`;
      const input = flow.querySelector('#setup-api-key');
      const connect = flow.querySelector('[data-setup-action="connect"]');
      flow.querySelector('[data-setup-action="back"]')?.addEventListener('click', renderProviders);
      flow.querySelector('[data-setup-action="toggle-key"]')?.addEventListener('click', () => {
        if (!input) return;
        input.type = input.type === 'password' ? 'text' : 'password';
        input.focus();
      });
      input?.addEventListener('input', () => {
        input.removeAttribute('aria-invalid');
        showError('');
      });
      input?.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          connect?.click();
        }
      });
      connect?.addEventListener('click', async () => {
        if (busy || !input || !connect) return;
        const apiKey = input.value.trim();
        if (!apiKey) {
          input.setAttribute('aria-invalid', 'true');
          showError(t('app.setupApiKeyRequired'));
          input.focus();
          return;
        }
        const token = ++attempt;
        setBusy(connect, t('app.setupTesting'));
        showError('');
        try {
          const response = await fetch('/api/providers/test', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...authHeaders() },
            body: JSON.stringify({
              baseUrl: preset.baseUrl,
              apiKey,
              apiFormat: 'chat-completions',
              model: preset.model,
            }),
          });
          const data = await response.json().catch(() => ({}));
          if (!flow.isConnected || token !== attempt) return;
          if (!response.ok || !data.success) {
            showError(t('app.connectFailPrefix') + (data.error || t('app.unknownError')));
            connect.disabled = false;
            connect.textContent = t('app.setupConnectPrimary');
            busy = false;
            return;
          }
          const rollback = captureSetupRollback();
          const settings = getModelSettings();
          let provider = window.HLabsLocalProviders.findProviderForBaseUrl(
            settings.customProviders,
            preset.baseUrl
          );
          if (!provider) {
            provider = {
              id: 'custom-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
              name: preset.name,
              baseUrl: preset.baseUrl,
              apiKey,
              apiFormat: 'chat-completions',
              models: [],
            };
            settings.customProviders.push(provider);
          }
          provider.name = preset.name;
          provider.baseUrl = preset.baseUrl;
          provider.apiKey = apiKey;
          provider.apiFormat = 'chat-completions';
          if (!Array.isArray(provider.models)) provider.models = [];
          let model = provider.models.find((entry) => entry && entry.id === preset.model);
          if (!model) {
            model = {
              id: preset.model,
              displayName: preset.model,
              contextLength: preset.ctx,
              inputTypes: ['text'],
            };
            provider.models.push(model);
          } else {
            if (!model.displayName) model.displayName = preset.model;
            if (!model.contextLength) model.contextLength = preset.ctx;
            if (!Array.isArray(model.inputTypes)) model.inputTypes = ['text'];
          }
          settings.disabledModels = (settings.disabledModels || []).filter(
            (id) => id !== provider.id && id !== preset.model
          );
          await finishSetup(
            provider.id,
            preset.model,
            preset.name,
            rollback,
            'app.setupConnectPrimary'
          );
        } catch {
          if (!flow.isConnected || token !== attempt) return;
          showError(t('app.connectFailNet'));
          connect.disabled = false;
          connect.textContent = t('app.setupConnectPrimary');
          busy = false;
        }
      });
      input?.focus();
    }

    function renderLocalStep(key) {
      const preset = SETUP_PRESETS[key];
      attempt += 1;
      busy = false;
      flow.innerHTML = `
        <header class="setup-flow-head">
          ${stepsHtml(2)}
          <h2 id="setup-flow-title">${t('app.setupLocalTitle', { name: preset.name })}</h2>
          <p>${t('app.setupLocalHint')}</p>
        </header>
        <div class="setup-flow-content">
          <div class="setup-connection-card">
            <span class="setup-provider-mark" aria-hidden="true">${escape(preset.name.slice(0, 1))}</span>
            <div>
              <strong>${escape(preset.name)}</strong>
              <small>${escape(t('app.setupLocalMeta'))}</small>
            </div>
          </div>
          <p id="setup-feedback" class="setup-feedback" role="alert" hidden></p>
        </div>
        <div class="setup-flow-actions">
          <button type="button" class="secondary" data-setup-action="back">${t('app.setupBack')}</button>
          <button type="button" class="primary" data-setup-action="discover">
            ${t('app.setupLocalAction')}
          </button>
        </div>`;
      const discover = flow.querySelector('[data-setup-action="discover"]');
      flow.querySelector('[data-setup-action="back"]')?.addEventListener('click', renderProviders);
      discover?.addEventListener('click', async () => {
        if (busy || !discover) return;
        const token = ++attempt;
        setBusy(discover, t('app.setupLocalSearching'));
        showError('');
        try {
          const response = await fetch('/api/providers/local', { headers: authHeaders() });
          if (!response.ok) throw new Error('local discovery failed');
          const body = await response.json();
          if (!flow.isConnected || token !== attempt) return;
          const target = window.HLabsLocalProviders.normalizeBaseUrl(preset.baseUrl);
          const discovered = (Array.isArray(body?.providers) ? body.providers : []).find(
            (item) => window.HLabsLocalProviders.normalizeBaseUrl(item?.baseUrl) === target
          );
          const foundModels = Array.isArray(discovered?.models) ? discovered.models : [];
          if (!discovered || !foundModels.length) {
            showError(t('app.setupLocalNotFound', { name: preset.name }));
            discover.disabled = false;
            discover.textContent = t('app.setupLocalAction');
            busy = false;
            return;
          }
          const rollback = captureSetupRollback();
          const settings = getModelSettings();
          window.HLabsLocalProviders.mergeDiscoveredProvider(settings, discovered);
          const provider = window.HLabsLocalProviders.findProviderForBaseUrl(
            settings.customProviders,
            preset.baseUrl
          );
          const modelId = provider?.models?.[0]?.id;
          if (!provider || !modelId) {
            showError(t('app.setupLocalNotFound', { name: preset.name }));
            discover.disabled = false;
            discover.textContent = t('app.setupLocalAction');
            busy = false;
            return;
          }
          settings.disabledModels = (settings.disabledModels || []).filter(
            (id) => id !== provider.id && id !== modelId
          );
          await finishSetup(provider.id, modelId, preset.name, rollback, 'app.setupLocalAction');
        } catch {
          if (!flow.isConnected || token !== attempt) return;
          showError(t('app.connectFailNet'));
          discover.disabled = false;
          discover.textContent = t('app.setupLocalAction');
          busy = false;
        }
      });
      discover?.focus();
    }

    function captureSetupRollback() {
      let storedModel = null;
      try {
        storedModel = localStorage.getItem('hlabs_model');
      } catch {
        storedModel = null;
      }
      return {
        modelSettings: JSON.parse(JSON.stringify(getModelSettings())),
        model: state.model,
        selectedProviderId: state.selectedProviderId,
        storedModel,
      };
    }

    async function finishSetup(providerId, modelId, name, rollback, retryKey) {
      state.selectedProviderId = providerId;
      state.model = modelId;
      try {
        localStorage.setItem('hlabs_model', modelId);
      } catch {
        /* storage unavailable — the session still has the model */
      }
      try {
        await saveModelSettings();
      } catch {
        // A failed write must not leave a drafted provider/model in memory:
        // the composer could otherwise unlock with a model that was never saved.
        state.modelSettings = rollback.modelSettings;
        state.model = rollback.model;
        state.selectedProviderId = rollback.selectedProviderId;
        try {
          if (rollback.storedModel === null) localStorage.removeItem('hlabs_model');
          else localStorage.setItem('hlabs_model', rollback.storedModel);
        } catch {
          /* storage unavailable — best effort */
        }
        rebuildModelList();
        showError(t('app.saveFailed'));
        const button = flow.querySelector('.setup-flow-actions .primary');
        if (button) {
          button.disabled = false;
          button.textContent = t(retryKey);
        }
        busy = false;
        return;
      }
      closeSettingsModal();
      showToast(t('app.setupSuccess', { name }));
      refreshWelcomeSetup();
    }

    if (initialKey && SETUP_PRESETS[initialKey]) {
      if (SETUP_PRESETS[initialKey].kind === 'local') renderLocalStep(initialKey);
      else renderCloudStep(initialKey);
    } else {
      renderProviders();
    }
  }

  /**
   * Ask the server which local inference servers are running, then fold the
   * answer into the provider list.
   *
   * The merge rules live in public/js/local-providers.js (pure, unit-tested):
   * re-running discovery updates the existing entry for the same base URL
   * instead of duplicating it, and never removes a model the user added.
   */
  async function discoverLocalProviders() {
    const button = document.getElementById('discover-local-btn');
    if (button) button.disabled = true;
    showToast(t('app.discovering'));
    try {
      const response = await fetch('/api/providers/local', { headers: authHeaders() });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = await response.json();
      const found = Array.isArray(body?.providers) ? body.providers : [];
      const settings = getModelSettings();
      let totalAdded = 0;
      let serverCount = 0;
      for (const discovered of found) {
        const summary = window.HLabsLocalProviders.mergeDiscoveredProvider(settings, discovered);
        totalAdded += summary.added;
        if (summary.total > 0 || summary.added > 0) serverCount += 1;
        // Select the first server we actually added something for, so the user
        // lands on a filled-in panel instead of an unchanged list.
        if (summary.added > 0 && !state.selectedProviderId) {
          const match = window.HLabsLocalProviders.findProviderForBaseUrl(
            settings.customProviders,
            discovered.baseUrl
          );
          if (match) state.selectedProviderId = match.id;
        }
      }
      await saveModelSettings();
      renderModelSettings();
      if (!found.length) {
        // Nothing running: name what we looked for instead of a bare failure.
        const errors = Array.isArray(body?.errors) ? body.errors : [];
        showToast(
          errors.length
            ? t('app.discoverNone', { names: errors.map((e) => e.name).join(' / ') })
            : t('app.discoverNoneGeneric')
        );
      } else {
        showToast(t('app.discoverDone', { n: totalAdded, servers: serverCount }));
      }
    } catch {
      showToast(t('app.connectFailNet'));
    } finally {
      if (button) button.disabled = false;
    }
  }

  /**
   * 拉取供应商自己的模型列表（POST /api/providers/models）。
   *
   * 与「发现本地模型」走同一条合并链路（HLabsLocalProviders.mergeDiscoveredProvider），
   * 因此重跑是幂等的：已存在的模型不动、只补空缺的元数据，用户手填的字段永远优先。
   * 表单里尚未保存的 URL/Key 先暂存进内存对象再拉取，否则用的是旧值，合并也会按旧
   * baseUrl 匹配成另一个供应商（与 add-model 面板同一套暂存约定）。
   */
  async function fetchProviderModels(providerId) {
    const settings = getModelSettings();
    const prov = settings.customProviders.find((p) => p.id === providerId);
    if (!prov) return null;
    stashProviderForm(document.getElementById('provider-detail'), prov);
    if (!prov.baseUrl) {
      showToast(t('app.needBaseUrl'));
      return null;
    }
    showToast(t('app.fetchingModels'));
    try {
      const response = await fetch('/api/providers/models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({
          baseUrl: prov.baseUrl,
          apiKey: prov.apiKey,
          apiFormat: prov.apiFormat,
        }),
      });
      const data = await response.json();
      if (!data.success) {
        showToast(t('app.connectFailPrefix') + (data.error || t('app.unknownError')));
        return null;
      }
      const summary = window.HLabsLocalProviders.mergeDiscoveredProvider(settings, {
        name: prov.name,
        baseUrl: prov.baseUrl,
        models: Array.isArray(data.models) ? data.models : [],
      });
      await saveModelSettings();
      renderModelSettings();
      if (!summary.total) {
        showToast(t('app.fetchModelsNone'));
      } else {
        showToast(t('app.fetchModelsDone', { n: summary.total, added: summary.added }));
      }
      return summary;
    } catch {
      showToast(t('app.connectFailNet'));
      return null;
    }
  }

  let catalogEnriching = false;

  /**
   * Back-fill catalog metadata (window, name, thinking levels) for models that
   * were saved before a lookup, or saved from the add-model form without a blur.
   * One round trip; a miss is remembered so the next page load does not ask again.
   * A network failure is not remembered — the next load retries.
   */
  async function enrichConfiguredModels() {
    if (catalogEnriching || !window.HLabsLocalProviders?.modelNeedsCatalogMeta) return;
    const settings = getModelSettings();
    const pending = [];
    for (const provider of settings.customProviders || []) {
      for (const model of provider.models || []) {
        if (window.HLabsLocalProviders.modelNeedsCatalogMeta(model)) pending.push(model);
      }
    }
    if (!pending.length) return;
    const before = JSON.stringify(settings);
    catalogEnriching = true;
    try {
      const ids = [...new Set(pending.map((model) => model.id))].slice(0, 40);
      const response = await fetch(
        `/api/providers/model-meta?ids=${encodeURIComponent(ids.join(','))}`,
        { headers: authHeaders(), signal: AbortSignal.timeout(8_000) }
      );
      const data = await response.json();
      const metas = data?.metas && typeof data.metas === 'object' ? data.metas : null;
      if (!metas || settings !== getModelSettings() || JSON.stringify(settings) !== before) return;
      let changed = 0;
      for (const model of pending) {
        const meta = metas[model.id];
        if (!meta || typeof meta !== 'object') continue;
        model.catalogChecked = true;
        if (window.HLabsLocalProviders.applyCatalogMeta(model, meta)) changed += 1;
      }
      if (changed > 0 || pending.some((model) => model.catalogChecked)) {
        await window.HLabsStorage.cacheModelMetadata?.(before, settings);
        if (settings !== getModelSettings()) return;
        rebuildModelList();
        if (canRefreshModelSettings()) renderModelSettings();
      }
      if (changed > 0) showToast(t('app.catalogMetaFilled', { n: changed }));
    } catch {
      // Catalog unreachable is a normal outcome. Leave catalogChecked unset so
      // the next load tries again without suggesting unverified levels.
    } finally {
      catalogEnriching = false;
    }
  }

  function canRefreshModelSettings() {
    const panel = document.querySelector('.settings-panel[data-panel="models"].active');
    if (!panel || document.getElementById('add-model-modal')) return false;
    const active = document.activeElement;
    if (!active || !panel.contains(active)) return true;
    return !/^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName);
  }

  /** Returns { baseUrl, apiKey, apiFormat } for a custom model, or {} when unconfigured. */
  function getModelProviderConfig(modelId) {
    const model = state.modelList.find((m) => m.id === modelId);
    if (model?.baseUrl) {
      return {
        baseUrl: model.baseUrl,
        apiKey: model.apiKey || undefined,
        // The provider's wire dialect. The server refuses the ones it cannot
        // chat over with one actionable sentence, instead of posting an
        // OpenAI-shaped body to an endpoint that cannot read it.
        apiFormat: model.apiFormat || undefined,
      };
    }
    return {};
  }

  /**
   * The model's configured context window in tokens, or 0 when unknown.
   *
   * Configured per model in 设置 → 模型 (`contextLength`, free text: "64K" or
   * "200000"). Sending it lets the server size the prompt budget without a
   * catalog round-trip; an unparseable value yields 0 so the field is omitted
   * and the server falls back on its own lookup.
   */
  function contextWindowFor(modelId) {
    const model = state.modelList.find((m) => m.id === modelId);
    if (!model) return 0;
    return window.HLabsUtils.parseContextLength(model.contextLength) || 0;
  }

  /**
   * The character budget the SERVER will trim this turn's prompt to.
   *
   * Mirrors src/utils/token-budget.ts via HLabsUtils.budgetCharsForWindow (a
   * test pins the two formulas together), so client-side decisions such as
   * "how much of the window may a whole document occupy" are made against the
   * same number the server enforces — not against the raw window.
   */
  function serverBudgetChars(modelId) {
    const window_ = contextWindowFor(modelId);
    return window.HLabsUtils.budgetCharsForWindow(window_ || undefined);
  }

  // ─── Model Settings Panel (two-column) ─────────────────────

  function capabilityFields(prefix, model = {}) {
    const edit = prefix === 'edit-model';
    const field = edit ? 'detail-field' : 'model-modal-field';
    const label = edit ? 'detail-field-label' : 'model-modal-label';
    const pill = (key, title, checked) =>
      `<label class="modality-pill"><input type="checkbox" id="${prefix}-${key}"${checked ? ' checked' : ''} />${escapeHtml(title)}</label>`;
    const levels = window.HLabsUtils.thinkingDepthsFor(model);
    return `
      <div class="${field} model-capabilities">
        <div class="${label}">${t('app.modelInputTypes')}</div>
        <div class="modality-pills">
          <span class="modality-pill is-locked"><input type="checkbox" checked disabled aria-label="${t('app.modalityText')}" />${t('app.modalityText')}</span>
          ${pill('image', t('app.modalityImage'), model.inputTypes?.includes('image'))}
          ${pill('video', t('app.modalityVideo'), model.inputTypes?.includes('video'))}
        </div>
        <small class="model-modal-hint video-hint">${t('app.videoHelp')}</small>
      </div>
      <div class="${field} model-capabilities">
        <div class="${label}">${t('app.effortLevels')}</div>
        <div class="modality-pills">
          ${window.HLabsUtils.thinkingEfforts
            .map((d) =>
              pill(d, d === 'xhigh' ? 'XHigh' : d[0].toUpperCase() + d.slice(1), levels.includes(d))
            )
            .join('')}
        </div>
        <small class="model-modal-hint">${t('app.effortHelp')}</small>
      </div>`;
  }

  function saveCapabilities(model, prefix) {
    const checked = (key) => document.getElementById(`${prefix}-${key}`)?.checked;
    model.inputTypes = ['text', ...['image', 'video'].filter(checked)];
    const levels = window.HLabsUtils.thinkingEfforts.filter(checked);
    model.thinkingLevels = ['none', ...levels];
    model.thinking = levels.length > 0;
  }

  function getModelSettings() {
    if (!state.modelSettings) state.modelSettings = { disabledModels: [], customProviders: [] };
    if (!state.modelSettings.disabledModels) state.modelSettings.disabledModels = [];
    if (!state.modelSettings.customProviders) state.modelSettings.customProviders = [];
    return state.modelSettings;
  }

  async function saveModelSettings() {
    await window.HLabsStorage.setSetting('modelSettings', state.modelSettings);
    rebuildModelList();
  }

  /** Rebuild state.modelList from base models + custom providers. */
  function rebuildModelList() {
    const base = Array.isArray(state._baseModelList) ? state._baseModelList : [];
    state.modelList = [...base];
    try {
      applyModelSettings();
    } catch (e) {
      console.error('applyModelSettings failed', e);
    }

    const firstAvail = state.modelList.find((m) => m.available !== false) || null;
    const saved = state.model || localStorage.getItem('hlabs_model');
    const savedAvail = state.modelList.find((m) => m.id === saved && m.available !== false) || null;
    state.model = savedAvail ? savedAvail.id : firstAvail ? firstAvail.id : null;
    if (state.model) localStorage.setItem('hlabs_model', state.model);

    updateModelDependentUI();
    refreshWelcomeSetup();

    // Always re-init selector if menu exists (safe to call multiple times)
    if (dom.modeControlMenu) {
      if (dom.modeControlMenu.dataset.ready !== '1') {
        initModelSelector();
      }
      // Re-render the dropdown content so new models appear immediately
      if (!dom.modeControlMenu.hidden) {
        renderModeControlMenu(dom.modeControlMenu.dataset.view || 'model');
      }
    }
  }

  const CUBE_SVG =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/></svg>';

  function renderModelSettings() {
    const list = document.getElementById('provider-list');
    const detail = document.getElementById('provider-detail');
    if (!list || !detail) return;

    const settings = getModelSettings();
    if (
      !state.selectedProviderId ||
      (!settings.customProviders.find((p) => p.id === state.selectedProviderId) &&
        settings.customProviders.length > 0)
    ) {
      state.selectedProviderId = settings.customProviders[0]?.id || null;
    }

    // Build provider list
    const customHtml = settings.customProviders
      .map((p) => {
        const enabled = !settings.disabledModels.includes(p.id);
        return `<button class="provider-item${state.selectedProviderId === p.id ? ' active' : ''}" data-provider="${escapeAttr(p.id)}" type="button">
        <span class="provider-item-icon">${CUBE_SVG}</span>
        <span class="provider-item-name">${escapeHtml(p.name)}</span>
        <span class="provider-item-status${enabled ? ' is-on' : ''}"></span>
      </button>`;
      })
      .join('');

    list.innerHTML = `
		      ${customHtml}
		      <button class="add-provider-btn discover-provider-btn" data-action="discover-local" type="button" id="discover-local-btn">${window.HLabsUtils.t('app.discoverLocal')}</button>
		    `;

    if (list.dataset.msDelegated !== '1') {
      list.dataset.msDelegated = '1';
      list.addEventListener('click', (event) => {
        const target = event.target.closest('button');
        if (!target || !list.contains(target)) return;
        if (target.classList.contains('provider-item')) {
          state.selectedProviderId = target.dataset.provider || null;
          renderModelSettings();
          return;
        }
        if (target.dataset.action === 'discover-local') {
          handleModelAction('discover-local', {}, detail);
        }
      });
    }

    // Render detail for selected provider
    const selectedCustom = settings.customProviders.find((p) => p.id === state.selectedProviderId);

    if (selectedCustom) {
      detail.innerHTML = renderCustomDetail(selectedCustom, settings);
    } else {
      detail.innerHTML =
        '<div style="display:flex;align-items:center;justify-content:center;height:100%;color:var(--text-muted);font-size:13px">' +
        t('app.selectProvider') +
        '</div>';
    }

    // Delegate detail events once on the persistent container: re-rendering the
    // provider detail no longer attaches ~5 listeners per model row.
    if (detail.dataset.msDelegated !== '1') {
      detail.dataset.msDelegated = '1';
      detail.addEventListener('click', (event) => {
        const target = event.target.closest('button');
        if (!target || !detail.contains(target)) return;
        if (target.classList.contains('detail-field-eye')) {
          const input = target.previousElementSibling;
          if (input) input.type = input.type === 'password' ? 'text' : 'password';
          return;
        }
        if (target.dataset.action) {
          handleModelAction(target.dataset.action, target.dataset, detail);
        }
      });
      // 开关监听 input 的 change，且动作属性用 data-switch-action 而非
      // data-action：label 会把点击转发给里面的 checkbox，冒泡回来再触发一次
      // click 委派——一次点击切换两次，净效果为零（曾经就是这样）。
      detail.addEventListener('change', (event) => {
        const input = event.target.closest('input[data-switch-action]');
        if (!input || !detail.contains(input)) return;
        handleModelAction(input.dataset.switchAction, input.dataset, detail);
      });
    }

    // 顶栏按钮在面板头里，不在 list/detail 的重绘范围内——元素跨渲染存活，
    // 每次渲染都 addEventListener 会叠加处理器（点一次建两个供应商），所以
    // 只绑一次；禁用/标题状态每次渲染照常刷新。
    const fetchBtn = document.getElementById('models-fetch-btn');
    if (fetchBtn) {
      const target = settings.customProviders.find((p) => p.id === state.selectedProviderId);
      const ready = Boolean(target && target.baseUrl);
      fetchBtn.disabled = !ready;
      fetchBtn.title = ready ? t('app.fetchModelsHint') : t('app.needBaseUrl');
      if (fetchBtn.dataset.bound !== '1') {
        fetchBtn.dataset.bound = '1';
        fetchBtn.addEventListener('click', () => {
          if (state.selectedProviderId) void fetchProviderModels(state.selectedProviderId);
        });
      }
    }
    const addProviderBtn = document.querySelector(
      '.settings-panel[data-panel="models"] .models-head-actions [data-action="add-provider"]'
    );
    if (addProviderBtn && addProviderBtn.dataset.bound !== '1') {
      addProviderBtn.dataset.bound = '1';
      addProviderBtn.addEventListener('click', () => handleModelAction('add-provider', {}, detail));
    }
  }

  function renderCustomDetail(p, settings) {
    const models = Array.isArray(p.models) ? p.models : [];
    const providerOn = !settings.disabledModels.includes(p.id);
    const modelsHtml = models
      .map((m) => {
        const badge =
          window.HLabsUtils.formatContextBadge(m.contextLength) ||
          (m.contextLength ? String(m.contextLength) : '200K');
        const vision = Array.isArray(m.inputTypes) && m.inputTypes.includes('image');
        const video = Array.isArray(m.inputTypes) && m.inputTypes.includes('video');
        const modelOn = !settings.disabledModels.includes(m.id);
        return `
	      <div class="model-list-item">
	        <span class="model-list-item-name">${escapeHtml(m.displayName || m.id)}</span>
	        <span class="model-list-item-badge">${escapeHtml(badge)}</span>
	        ${vision ? `<span class="model-list-item-badge is-vision">${escapeHtml(t('app.modalityImage'))}</span>` : ''}
	        ${video ? `<span class="model-list-item-badge is-vision">${escapeHtml(t('app.modalityVideo'))}</span>` : ''}
        <div class="model-list-item-actions">
	          <button class="model-list-item-icon" data-action="test-model" data-model="${escapeAttr(m.id)}" data-provider="${escapeAttr(p.id)}" type="button" title="${t('app.testConn')}">
	            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>
	          </button>
	          <button class="model-list-item-icon" data-action="edit-model" data-model="${escapeAttr(m.id)}" data-provider="${escapeAttr(p.id)}" type="button" title="${t('app.editModel')}">
	            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
	          </button>
	          <button class="model-list-item-icon danger" data-action="delete-model" data-model="${escapeAttr(m.id)}" data-provider="${escapeAttr(p.id)}" type="button" title="${t('app.deleteModel')}">
	            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-2 14a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2L5 6"/></svg>
	          </button>
	          <label class="switch model-switch" title="${t('app.enabled')}">
	            <input type="checkbox" data-switch-action="toggle-model" data-model="${escapeAttr(m.id)}"${modelOn ? ' checked' : ''} aria-label="${t('app.enabled')}" />
	            <span></span>
	          </label>
	        </div>
	      </div>`;
      })
      .join('');

    return `
      <div class="provider-detail-header">
        <div class="provider-detail-name">${escapeHtml(p.name)}</div>
        <label class="switch provider-switch" title="${t('app.enabled')}">
          <input type="checkbox" data-switch-action="toggle-provider" data-provider="${escapeAttr(p.id)}"${providerOn ? ' checked' : ''} aria-label="${t('app.enabled')}" />
          <span></span>
        </label>
        <button class="provider-delete-btn" data-action="delete-provider" data-provider="${escapeAttr(p.id)}" type="button" title="${t('app.deleteProvider')}">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-2 14a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/></svg>
        </button>
      </div>
      <div class="detail-field">
        <div class="detail-field-label">${window.HLabsUtils.t('app.displayName')}</div>
        <input class="detail-field-input" type="text" data-field="providerName" value="${escapeAttr(p.name)}" placeholder="${t('app.providerNamePlaceholder')}" maxlength="40" />
      </div>
      <div class="detail-field">
        <div class="detail-field-label">Base URL</div>
        <input class="detail-field-input" type="text" data-field="baseUrl" value="${escapeAttr(p.baseUrl || '')}" placeholder="https://api.example.com/v1" />
      </div>
      <div class="detail-field">
        <div class="detail-field-label">${window.HLabsUtils.t('app.apiFormat')}</div>
        <select class="detail-field-select" data-field="apiFormat">
          <option value="chat-completions"${p.apiFormat === 'chat-completions' ? ' selected' : ''}>Chat Completions (/chat/completions)</option>
          <option value="anthropic-messages"${p.apiFormat === 'anthropic-messages' ? ' selected' : ''}>Anthropic Messages (/v1/messages · ${t('app.apiFormatTestOnly')})</option>
          <option value="responses"${p.apiFormat === 'responses' ? ' selected' : ''}>Responses (/v1/responses · ${t('app.apiFormatTestOnly')})</option>
        </select>
      </div>
      <div class="detail-field">
        <div class="detail-field-label">API Key</div>
        <div class="detail-field-password">
          <input class="detail-field-input" type="password" data-field="apiKey" value="${escapeAttr(p.apiKey || '')}" placeholder="sk-..." autocomplete="off" />
          <button class="detail-field-eye" type="button" title="${t('app.showHide')}">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
          </button>
        </div>
      </div>
      <div class="model-list-head">
        <div class="detail-field-label" style="margin-bottom:0">${window.HLabsUtils.t('app.modelList')}</div>
        <button class="add-model-btn" data-action="add-model" data-provider="${escapeAttr(p.id)}" type="button">${window.HLabsUtils.t('app.addModel')}</button>
      </div>
      <div class="model-list">
        ${modelsHtml || '<div style="font-size:13px;color:var(--text-muted);padding:8px 0">' + t('app.noModels') + '</div>'}
      </div>
      <div class="provider-actions">
        <button class="provider-toggle-btn" data-action="test-connection" data-provider="${escapeAttr(p.id)}" type="button">${window.HLabsUtils.t('app.testConn')}</button>
        <button class="provider-toggle-btn active" data-action="save-provider" data-provider="${escapeAttr(p.id)}" type="button" style="background:var(--brand);border-color:var(--brand);color:#fff">${window.HLabsUtils.t('app.saveConfig')}</button>
      </div>
    `;
  }

  function readProviderForm(detail, prov) {
    const root = detail || document;
    const val = (field) => root.querySelector(`[data-field="${field}"]`)?.value;
    return {
      baseUrl: (val('baseUrl') ?? prov?.baseUrl ?? '').trim(),
      apiKey: val('apiKey') ?? prov?.apiKey ?? '',
      apiFormat: val('apiFormat') || prov?.apiFormat,
    };
  }

  /**
   * 把 provider 表单里尚未保存的编辑写回内存对象。add/edit-model 面板会整体
   * 替换 detail DOM，若不先暂存，用户已输入但没点「Save configuration」的
   * 名称/URL/Key 会被下一次重渲染用旧值冲掉。
   */
  function stashProviderForm(detail, prov) {
    if (!detail || !prov) return;
    const nameField = detail.querySelector('[data-field="providerName"]');
    if (nameField) prov.name = nameField.value.trim() || prov.name;
    const form = readProviderForm(detail, prov);
    prov.baseUrl = form.baseUrl;
    prov.apiKey = form.apiKey;
    prov.apiFormat = form.apiFormat;
  }

  function handleModelAction(action, dataset, detail) {
    const settings = getModelSettings();
    const toggle = (id) => {
      const idx = settings.disabledModels.indexOf(id);
      if (idx >= 0) settings.disabledModels.splice(idx, 1);
      else settings.disabledModels.push(id);
    };

    if (action === 'toggle-model') {
      toggle(dataset.model);
      saveModelSettings().then(() => renderModelSettings());
    } else if (action === 'toggle-provider') {
      toggle(dataset.provider);
      saveModelSettings().then(() => renderModelSettings());
    } else if (action === 'add-provider') {
      const id = 'custom-' + Date.now().toString(36);
      settings.customProviders.push({
        id,
        name: t('app.newProvider'),
        baseUrl: '',
        apiKey: '',
        apiFormat: 'chat-completions',
        models: [],
      });
      state.selectedProviderId = id;
      saveModelSettings().then(() => renderModelSettings());
    } else if (action === 'discover-local') {
      discoverLocalProviders();
    } else if (action === 'save-provider') {
      const pid = dataset.provider;
      const prov = settings.customProviders.find((p) => p.id === pid);
      if (!prov) return;
      const fields = detail.querySelectorAll('[data-field]');
      fields.forEach((f) => {
        if (f.dataset.field === 'providerName') prov.name = f.value.trim() || prov.name;
        else if (f.dataset.field === 'baseUrl') prov.baseUrl = f.value.trim();
        else if (f.dataset.field === 'apiFormat') prov.apiFormat = f.value;
        else if (f.dataset.field === 'apiKey') prov.apiKey = f.value;
      });
      saveModelSettings().then(() => {
        showToast(t('app.configSaved'));
        renderModelSettings();
        // 填了 URL+Key 保存即拉模型：还没有任何模型的供应商自动拉一次，之后要
        // 刷新列表（网关上了新模型）用「拉取模型」按钮。已有模型的（预设或手填）
        // 不再整表重拉，但缺的目录元数据和思考等级仍要补上。拉取失败只多个 toast，
        // 不影响已保存的配置。
        const saved = settings.customProviders.find((p) => p.id === pid);
        if (saved && saved.baseUrl && !(saved.models || []).length) {
          void fetchProviderModels(pid);
        } else {
          void enrichConfiguredModels();
        }
      });
    } else if (action === 'fetch-models') {
      void fetchProviderModels(dataset.provider);
    } else if (action === 'test-connection') {
      const pid = dataset.provider;
      const prov = settings.customProviders.find((p) => p.id === pid);
      const form = readProviderForm(detail, prov);
      if (!form.baseUrl) {
        showToast(t('app.needBaseUrl'));
        return;
      }
      showToast(t('app.testing'));
      fetch('/api/providers/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({
          baseUrl: form.baseUrl,
          apiKey: form.apiKey,
          apiFormat: form.apiFormat,
        }),
      })
        .then((r) => r.json())
        .then((d) => {
          showToast(
            d.success
              ? t('app.connectOk')
              : t('app.connectFailPrefix') + (d.error || t('app.unknownError'))
          );
        })
        .catch(() => showToast(t('app.connectFailNet')));
    } else if (action === 'test-model') {
      const pid = dataset.provider;
      const prov = settings.customProviders.find((p) => p.id === pid);
      const form = readProviderForm(detail, prov);
      if (!form.baseUrl) {
        showToast(t('app.needBaseUrl'));
        return;
      }
      showToast(t('app.testing'));
      fetch('/api/providers/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({
          baseUrl: form.baseUrl,
          apiKey: form.apiKey,
          apiFormat: form.apiFormat,
          model: dataset.model,
        }),
      })
        .then((r) => r.json())
        .then((d) => {
          showToast(
            d.success
              ? t('app.connectOk')
              : t('app.connectFailPrefix') + (d.error || t('app.unknownError'))
          );
        })
        .catch(() => showToast(t('app.connectFailNet')));
    } else if (action === 'edit-model') {
      const pid = dataset.provider;
      const mid = dataset.model;
      const prov = settings.customProviders.find((p) => p.id === pid);
      if (!prov) return;
      const model = (prov.models || []).find((m) => m.id === mid);
      if (!model) return;
      stashProviderForm(detail, prov);
      detail.innerHTML = `
        <div class="provider-detail-header">
          <div class="provider-detail-name" style="font-size:17px">${window.HLabsUtils.t('app.editModelTitle')}</div>
        </div>
        <div class="detail-field">
          <div class="detail-field-label">${window.HLabsUtils.t('app.modelId')}</div>
          <input class="detail-field-input" type="text" value="${escapeAttr(model.id)}" disabled style="opacity:0.6" />
        </div>
        <div class="detail-field">
          <div class="detail-field-label">${window.HLabsUtils.t('app.contextWindow')}</div>
          <input class="detail-field-input" id="edit-model-ctx" type="text" value="${escapeAttr(model.contextLength || '200000')}" maxlength="20" />
        </div>
        <div class="detail-field">
          <div class="detail-field-label">${window.HLabsUtils.t('app.maxOutputTokens')}</div>
          <input class="detail-field-input" id="edit-model-maxout" type="text" inputMode="numeric" value="${escapeAttr(model.maxOutputTokens || '')}" placeholder="${window.HLabsUtils.t('app.maxOutPlaceholder')}" maxlength="20" />
        </div>
        ${capabilityFields('edit-model', model)}
        <div class="detail-field">
          <div class="detail-field-label">${window.HLabsUtils.t('app.modelOutputTypes')}</div>
          <div class="modality-pills">
            <span class="modality-pill is-locked"><input type="checkbox" checked disabled aria-label="${window.HLabsUtils.t('app.modalityText')}" />${window.HLabsUtils.t('app.modalityText')}<svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="3" y="7" width="10" height="7" rx="1.5" stroke="currentColor" stroke-width="1.3"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg></span>
          </div>
        </div>
        <div class="provider-actions" style="margin-top:20px">
          <button class="provider-toggle-btn" data-action="cancel-edit-model" type="button">${window.HLabsUtils.t('app.cancel')}</button>
          <button class="provider-toggle-btn active" data-action="confirm-edit-model" data-provider="${escapeAttr(pid)}" data-model="${escapeAttr(mid)}" type="button" style="background:var(--brand);border-color:var(--brand);color:#fff">${window.HLabsUtils.t('app.save')}</button>
        </div>
      `;
    } else if (action === 'add-model') {
      const pid = dataset.provider;
      const prov = settings.customProviders.find((p) => p.id === pid);
      if (!prov) return;
      stashProviderForm(detail, prov);
      openAddModelModal(pid);
    } else if (action === 'delete-model') {
      const prov = settings.customProviders.find((p) => p.id === dataset.provider);
      if (!prov) return;
      prov.models = (prov.models || []).filter((m) => m.id !== dataset.model);
      const idx = settings.disabledModels.indexOf(dataset.model);
      if (idx >= 0) settings.disabledModels.splice(idx, 1);
      saveModelSettings().then(() => renderModelSettings());
    } else if (action === 'cancel-edit-model') {
      renderModelSettings();
    } else if (action === 'confirm-edit-model') {
      const pid = dataset.provider;
      const mid = dataset.model;
      const prov2 = settings.customProviders.find((p) => p.id === pid);
      if (!prov2) return;
      const model2 = (prov2.models || []).find((m) => m.id === mid);
      if (!model2) return;
      const displayEl = document.getElementById('edit-model-display');
      if (displayEl) model2.displayName = displayEl.value.trim() || model2.id;
      model2.contextLength = document.getElementById('edit-model-ctx')?.value.trim() || '200000';
      const maxOut = document.getElementById('edit-model-maxout')?.value.trim();
      if (maxOut) model2.maxOutputTokens = maxOut;
      else delete model2.maxOutputTokens;
      saveCapabilities(model2, 'edit-model');
      saveModelSettings().then(() => renderModelSettings());
    } else if (action === 'delete-provider') {
      if (!confirm(t('app.confirmDeleteProvider'))) return;
      settings.customProviders = settings.customProviders.filter((p) => p.id !== dataset.provider);
      state.selectedProviderId = null;
      saveModelSettings().then(() => renderModelSettings());
    }
  }

  /**
   * 「添加模型」模态框（获取不到模型时的手动录入通道）。
   *
   * 智能配置开着时，模型 ID 失焦即向 /api/providers/model-meta 查一份公开目录
   * 元数据，把上下文窗口 / 最大输出 / 输入类型补上空缺；关掉则完全手填。
   * 目录里没有这个模型是正常结果——留默认值，不报错。
   */
  function openAddModelModal(pid) {
    document.getElementById('add-model-modal')?.remove();
    const dialog = document.querySelector('.settings-dialog');
    if (!dialog) return;

    const overlay = document.createElement('div');
    overlay.className = 'model-modal-overlay';
    overlay.id = 'add-model-modal';
    overlay.innerHTML = `
      <div class="model-modal-card" role="dialog" aria-modal="true" aria-label="${escapeAttr(t('app.addModelTitle'))}">
        <header class="model-modal-head">
          <span>${escapeHtml(t('app.addModelTitle'))}</span>
          <button class="model-modal-close" type="button" data-mm="close" aria-label="${t('app.cancel')}">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>
          </button>
        </header>
        <div class="model-modal-body">
          <div class="model-modal-smart">
            <span class="model-modal-smart-label">${escapeHtml(t('app.smartConfig'))}<span class="hint-dot" title="${escapeAttr(t('app.smartConfigHint'))}">?</span></span>
            <label class="switch"><input type="checkbox" id="mm-smart" checked aria-label="${t('app.smartConfig')}" /><span></span></label>
          </div>
          <div class="model-modal-field">
            <label for="mm-id">${escapeHtml(t('app.modelId'))}</label>
            <input class="detail-field-input" id="mm-id" type="text" placeholder="${escapeAttr(t('app.modelId'))}" maxlength="100" autofocus />
            <small class="model-modal-hint" id="mm-smart-hint">${escapeHtml(t('app.smartConfigHint'))}</small>
          </div>
          <div class="model-modal-field">
            <label for="mm-ctx">${escapeHtml(t('app.contextWindow'))}</label>
            <input class="detail-field-input" id="mm-ctx" type="text" value="200000" placeholder="${escapeAttr(t('app.ctxPlaceholder'))}" maxlength="20" />
          </div>
          <div class="model-modal-field">
            <label for="mm-maxout">${escapeHtml(t('app.maxOutputTokens'))}</label>
            <input class="detail-field-input" id="mm-maxout" type="text" inputMode="numeric" placeholder="${escapeAttr(t('app.maxOutPlaceholder'))}" maxlength="20" />
          </div>
          <details class="model-modal-advanced">
            <summary>${escapeHtml(t('app.advancedConfig'))}</summary>
            ${capabilityFields('mm')}
          </details>
        </div>
        <footer class="model-modal-foot">
          <button class="model-modal-reset" type="button" data-mm="reset">${escapeHtml(t('app.resetForm'))}</button>
          <div class="model-modal-foot-actions">
            <button class="secondary model-modal-cancel" type="button" data-mm="close">${escapeHtml(t('app.cancel'))}</button>
            <button class="primary model-modal-save" type="button" data-mm="save">${escapeHtml(t('app.save'))}</button>
          </div>
        </footer>
      </div>`;
    dialog.appendChild(overlay);

    const $ = (sel) => overlay.querySelector(sel);
    const close = () => overlay.remove();
    const idInput = $('#mm-id');
    const ctxInput = $('#mm-ctx');
    const maxOutInput = $('#mm-maxout');
    const capabilities = ['image', 'video', ...window.HLabsUtils.thinkingEfforts];
    const touched = new Set();
    for (const key of capabilities) {
      $('#mm-' + key)?.addEventListener('change', () => touched.add(key));
    }
    const resetCapabilities = () => {
      pendingMetaId = '';
      pendingFetch = null;
      pendingMeta = null;
      for (const key of capabilities) {
        const input = $('#mm-' + key);
        if (input && !touched.has(key)) input.checked = false;
      }
    };
    idInput?.addEventListener('input', resetCapabilities);
    const smartInput = $('#mm-smart');
    const smartHint = $('#mm-smart-hint');
    let pendingMeta = null;
    let pendingMetaId = '';
    let pendingFetch = null;
    idInput?.focus();

    const syncSmartHint = () => {
      if (smartHint) smartHint.hidden = !smartInput?.checked;
    };
    syncSmartHint();
    smartInput?.addEventListener('change', () => {
      syncSmartHint();
      if (!smartInput.checked) resetCapabilities();
      else if (idInput.value.trim()) void fetchSmartMeta(idInput.value.trim());
    });

    // 智能配置：失焦查一次目录，只补空缺——用户已改过的字段不动。
    const applySmartMeta = (meta) => {
      if (!meta || typeof meta !== 'object') return;
      if (
        ctxInput &&
        meta.contextLength &&
        (!ctxInput.value.trim() ||
          window.HLabsLocalProviders?.isPlaceholderContext?.(ctxInput.value))
      ) {
        ctxInput.value = meta.contextLength;
      }
      if (maxOutInput && meta.maxOutputTokens && !maxOutInput.value.trim()) {
        maxOutInput.value = meta.maxOutputTokens;
      }
      const levels = window.HLabsUtils.thinkingDepthsFor(meta);
      for (const key of capabilities) {
        const input = $('#mm-' + key);
        if (input && !touched.has(key)) {
          input.checked =
            key === 'image' || key === 'video'
              ? Boolean(meta.inputTypes?.includes(key))
              : levels.includes(key);
        }
      }
    };
    const fetchSmartMeta = (id) => {
      if (!id) return Promise.resolve(null);
      // Join the blur lookup instead of resolving with a meta that has not
      // arrived yet — save-without-leaving-the-field used to persist nothing.
      if (pendingMetaId === id && pendingFetch) return pendingFetch;
      pendingMetaId = id;
      pendingMeta = null;
      pendingFetch = fetch(`/api/providers/model-meta?id=${encodeURIComponent(id)}`, {
        headers: authHeaders(),
        signal: AbortSignal.timeout(6_000),
      })
        .then((r) => r.json())
        .then((d) => {
          if (!smartInput?.checked || idInput.value.trim() !== id || pendingMetaId !== id)
            return null;
          pendingMeta = d?.meta || {};
          applySmartMeta(pendingMeta);
          return pendingMeta;
        })
        .catch(() => pendingMeta);
      return pendingFetch;
    };
    idInput?.addEventListener('blur', () => {
      if (!smartInput?.checked) return;
      const id = idInput.value.trim();
      if (!id) return;
      void fetchSmartMeta(id);
    });

    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) close();
    });
    overlay.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') close();
    });
    overlay.querySelectorAll('[data-mm]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const what = btn.dataset.mm;
        if (what === 'close') {
          close();
          return;
        }
        if (what === 'reset') {
          idInput.value = '';
          ctxInput.value = '200000';
          maxOutInput.value = '';
          touched.clear();
          resetCapabilities();
          idInput.focus();
          return;
        }
        // save — if 智能配置 is on and the blur lookup has not landed yet, wait
        // for it so a click-save without leaving the id field still gets the
        // window and the thinking levels.
        const name = idInput.value.trim();
        if (!name) {
          showToast(t('app.needModelId'));
          return;
        }
        const finishSave = (meta) => {
          if (idInput.value.trim() !== name || !overlay.isConnected) return;
          const prov2 = getModelSettings().customProviders.find((p) => p.id === pid);
          if (!prov2) return;
          if (!Array.isArray(prov2.models)) prov2.models = [];
          if (prov2.models.some((m) => m.id === name)) {
            showToast(t('app.modelExists'));
            return;
          }
          const entry = { id: name, displayName: name };
          const ctx = ctxInput.value.trim();
          if (ctx) entry.contextLength = ctx;
          const maxOut = maxOutInput.value.trim();
          if (maxOut) entry.maxOutputTokens = maxOut;
          saveCapabilities(entry, 'mm');
          if (smartInput?.checked && meta && typeof meta === 'object') {
            entry.catalogChecked = true;
            window.HLabsLocalProviders?.applyCatalogMeta?.(entry, meta);
          }
          prov2.models.push(entry);
          close();
          saveModelSettings().then(() => renderModelSettings());
        };
        if (smartInput?.checked) {
          fetchSmartMeta(name).then((meta) => finishSave(meta));
          return;
        }
        finishSave(null);
      });
    });
  }

  window.HLabsModelSettingsUi = {
    init,
    SETUP_PRESETS,
    getModelProviderConfig,
    contextWindowFor,
    serverBudgetChars,
    getModelSettings,
    saveModelSettings,
    rebuildModelList,
    renderModelSettings,
    handleModelAction,
    openAddModelModal,
    startSetupWithPreset,
    openSetupWizard,
    discoverLocalProviders,
    fetchProviderModels,
    enrichConfiguredModels,
    canRefreshModelSettings,
  };
})();
