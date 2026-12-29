/* ─── HLabs Mode Bridge (chat ⇄ code 过渡方向握手) ───
 * 两侧页面共用的 head 阻塞脚本(chat 页 CSP 禁内联脚本,故必须外部文件):
 * 1) 首帧前恢复导航方向标记 sessionStorage['hlabs-mode-dir'] → <html data-vt-dir>,
 *    供 mode-transition.css 选定入场动画,随后清除标记避免影响刷新;
 * 2) 通过工作区菜单切换到聊天。
 */
(function () {
  'use strict';

  // 只在顶层文档运行:chat 页的预热 iframe 指向同源 /harness/,同样会加载本脚本,
  // 且与其共享 sessionStorage——若不排除,iframe 会在整页导航发起前消费掉方向标记
  if (window.top !== window) return;

  try {
    var dir = sessionStorage.getItem('hlabs-mode-dir');
    if (dir) {
      sessionStorage.removeItem('hlabs-mode-dir');
      document.documentElement.setAttribute('data-vt-dir', dir);
    }
  } catch {
    void 0;
  }
})();

// Both pages use the same workspace picker.
(function () {
  if (window.top !== window) return;
  // Keep the native plugin and More rows in the same scrolling list as our links.
  // The harness replaces these containers when the sidebar or active pane changes.
  function mountCodeWorkspace(picker, shortcuts, english) {
    const root = document.getElementById('root');
    if (!root) return;
    const desk = document.createElement('div');
    desk.className = 'code-desk';
    for (const [title, path, action] of [
      [
        english ? 'Collapse sidebar' : '折叠侧栏',
        'M5 3h14q2 0 2 2v14q0 2-2 2H5q-2 0-2-2V5q0-2 2-2M9 3v18',
        () => sidebar?.querySelector('[data-sidebar-toggle]')?.click(),
      ],
      [english ? 'Back' : '后退', 'm14 6-6 6 6 6', () => history.back()],
      [english ? 'Forward' : '前进', 'm10 6 6 6-6 6', () => history.forward()],
    ]) {
      const actionButton = document.createElement('button');
      actionButton.type = 'button';
      actionButton.title = title;
      actionButton.setAttribute('aria-label', title);
      actionButton.onclick = action;
      actionButton.innerHTML =
        '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="' +
        path +
        '"/></svg>';
      desk.append(actionButton);
    }
    document.body.append(desk);
    let sidebar;
    function attachNavigation() {
      if (!sidebar?.isConnected) {
        sidebar = root.querySelector("[class$='_sidebarCol']");
        if (!sidebar) return;
      }
      if (!picker.isConnected) sidebar.querySelector("[class$='_logoRow']")?.prepend(picker);
      if (!shortcuts.isConnected)
        sidebar.querySelector("[class$='_panelList']")?.prepend(shortcuts);
    }
    // The source PNG has a translucent matte (alpha 31/255). Remove it only
    // inside the welcome mark, keeping the original asset and antialiased edges.
    const filters = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    filters.setAttribute('width', '0');
    filters.setAttribute('height', '0');
    filters.setAttribute('aria-hidden', 'true');
    filters.innerHTML =
      '<defs><filter id="code-ink"><feComponentTransfer>' +
      '<feFuncA type="linear" slope="1.1384" intercept="-0.1384"/>' +
      '</feComponentTransfer></filter></defs>';
    document.body.append(filters);

    const heroSelector = "[class$='_composerHero']";
    const observed = new WeakSet();
    function welcome(hero) {
      if (observed.has(hero)) return;
      observed.add(hero);
      const mark = document.createElement('span');
      mark.className = 'code-mark';
      mark.setAttribute('aria-hidden', 'true');
      const question = document.createElement('div');
      question.className = 'project-question';
      const project = document.createElement('button');
      project.type = 'button';
      const workspace = () =>
        hero.querySelector("[class$='_heroWorkspaceRow'] button[class$='_workspace']");
      project.onclick = () => workspace()?.click();
      let previous;
      function sync() {
        const headline = hero.querySelector("[class$='_headline']");
        if (!headline) return;
        if (question.parentNode !== headline) headline.append(mark, question);
        const button = workspace();
        const name = button?.querySelector("[class$='_workspaceLabel']")?.textContent.trim() || '';
        if (name === previous) return;
        previous = name;
        if (
          name &&
          !/^(选择项目|选择工作区|未分组|Select project|Choose workspace|Ungrouped)$/i.test(name)
        ) {
          project.textContent = name;
          project.title = button.getAttribute('aria-label') || name;
          question.replaceChildren(
            english ? 'What would you like to build in ' : '你想在 ',
            project,
            english ? '?' : ' 中构建什么？'
          );
        } else {
          question.textContent = english ? 'What would you like to build?' : '你想构建什么？';
        }
      }
      sync();
      // Project names arrive after the home view, and may change in place.
      new MutationObserver(sync).observe(hero, {
        childList: true,
        characterData: true,
        subtree: true,
      });
    }
    attachNavigation();
    root.querySelectorAll(heroSelector).forEach(welcome);
    new MutationObserver((records) => {
      if (!picker.isConnected || !shortcuts.isConnected) attachNavigation();
      for (const { addedNodes } of records) {
        for (const node of addedNodes) {
          if (node.nodeType !== 1) continue;
          if (node.matches(heroSelector)) welcome(node);
          else node.querySelectorAll(heroSelector).forEach(welcome);
        }
      }
    }).observe(root, { childList: true, subtree: true });
  }

  document.addEventListener('DOMContentLoaded', () => {
    const code = document.querySelector('script[data-hlabs-code]');
    let picker = document.querySelector('.workspace-picker');
    if (code) {
      picker = document.createElement('div');
      picker.className = 'workspace-picker code-picker';
      picker.innerHTML =
        '<button type="button" id="workspace-switch" aria-controls="workspace-options" aria-expanded="false">HLabs Code</button>' +
        '<div id="workspace-options" hidden><button type="button">HLabs<small>创建、学习和探索</small></button>' +
        '<button type="button" aria-current="true">HLabs Code<small>构建、调试和发布</small></button></div>';
      picker.querySelector('#workspace-options button').onclick = () => {
        try {
          sessionStorage.setItem('hlabs-mode-dir', 'backward');
          document.documentElement.setAttribute('data-vt-dir', 'backward');
        } catch {
          void 0;
        }
        location.href = '/';
      };
      const shortcuts = document.createElement('div');
      shortcuts.className = 'code-shortcuts';
      const english = localStorage.getItem('hlabs_lang') === 'en';
      if (english) {
        const hints = picker.querySelectorAll('small');
        hints[0].textContent = 'Create, learn and explore';
        hints[1].textContent = 'Build, debug and ship';
        document.documentElement.classList.add('code-english');
      }
      for (const [path, title, label, icon] of [
        [
          '/#code-memory',
          '记忆',
          'Memory',
          'M4 10a8 8 0 1112 7v2H8v-2a8 8 0 01-4-7zM9 22h6M12 18v-6l3-3m-3 3L9 9',
        ],
      ]) {
        const link = document.createElement('a');
        link.href = path;
        link.innerHTML =
          '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="' +
          icon +
          '"/></svg>';
        link.append(english ? label : title);
        shortcuts.append(link);
      }
      mountCodeWorkspace(picker, shortcuts, english);
      // Use the same provider editor from the native Harness settings dialog too.
      document.addEventListener(
        'click',
        (event) => {
          const tab = event.target.closest?.('button[class*="_navCell"]');
          if (!tab || !/^(模型|Models)$/i.test(tab.textContent.trim())) return;
          event.preventDefault();
          event.stopPropagation();
          location.href = '/#code-models';
        },
        true
      );
      // Share the chat profile, without running chat startup migrations in Code.
      const load = (src) =>
        new Promise((resolve, reject) => {
          const script = document.createElement('script');
          script.src = src;
          script.onload = resolve;
          script.onerror = reject;
          document.head.append(script);
        });
      const ready = Promise.all([load('/storage.js?v=12'), load('/js/profile.js?v=3')])
        .then(() => window.HLabsStorage.connect())
        .then(() => window.HLabsStorage.syncLocalModels().catch(() => {}))
        .then(() => window.HLabsProfile.mount({ code: true }))
        .catch((error) => console.warn('HLabs profile unavailable', error));
      window.addEventListener('hlabs-model-selected', async ({ detail }) => {
        await ready;
        const store = window.HLabsStorage;
        try {
          await store.syncLocalModels();
          const settings = await store.getSetting('modelSettings');
          const provider = settings?.customProviders?.find(
            (p) => 'hlabs-chat-' + p.id === detail?.provider
          );
          if (!provider?.models.some((m) => m.id === detail.model)) return;
          const effort = detail.reasoningEffort === 'off' ? 'none' : detail.reasoningEffort;
          if (
            effort &&
            ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(effort)
          ) {
            settings.sharedEffort = effort;
            localStorage.setItem('hlabs_thinking_chat', effort);
          }
          localStorage.setItem('hlabs_model', detail.model);
          await store.setSetting('modelSettings', settings);
        } catch {
          console.warn('HLabs model preference could not be saved');
        }
      });
    }
    if (!picker) return;
    const button = picker.querySelector('#workspace-switch');
    const options = picker.querySelector('#workspace-options');
    const show = (open) => {
      options.hidden = !open;
      button.setAttribute('aria-expanded', String(open));
    };
    button.onclick = () => show(options.hidden);
    options.addEventListener('click', () => show(false));
    document.addEventListener('pointerdown', (e) => {
      if (!picker.contains(e.target)) show(false);
    });
    document.addEventListener('focusin', (e) => {
      if (!picker.contains(e.target)) show(false);
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !options.hidden) {
        show(false);
        button.focus();
      }
    });
  });
})();
