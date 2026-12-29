/* HLabs desktop shell status surface.
 *
 * The Electron preload exposes `window.hlabsDesktop` (getInfo/getState/
 * restartServer/openLogs/openDataDir/quit/onState), and the main process
 * broadcasts `hlabs:state` on every server lifecycle change. Nothing in the web
 * UI ever consumed any of it — so when the local server died mid-session the
 * window kept showing a working-looking page whose every request failed, with no
 * explanation and no way to recover except ⌘⌥R (a shortcut nobody knows).
 *
 * This file is a no-op in a browser (`window.hlabsDesktop` is undefined), so the
 * web build stays a plain web app. It is loaded last so the overlay styles win.
 */
(function () {
  'use strict';

  var shell = window.hlabsDesktop;
  if (!shell || typeof shell.onState !== 'function') return;

  var OVERLAY_ID = 'hlabs-shell-overlay';
  var overlay = null;
  var lastState = null;

  // `window.HLabsI18N` is only the dictionary; the translate function lives on
  // `window.HLabsUtils` (see public/js/i18n.js). Reading the wrong one meant
  // every label here silently fell back to its Chinese default, so the English
  // dictionary entries for `shell.*` were unreachable.
  function t(key, fallback) {
    try {
      var value = window.HLabsUtils && window.HLabsUtils.t ? window.HLabsUtils.t(key) : '';
      return value && value !== key ? value : fallback;
    } catch {
      return fallback;
    }
  }

  function button(label, onClick) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = label;
    btn.style.cssText = [
      'padding:7px 14px',
      'border:1px solid #cbd5e1',
      'border-radius:8px',
      'background:#fff',
      'color:#0f172a',
      'font-size:13px',
      'cursor:pointer',
    ].join(';');
    btn.addEventListener('click', onClick);
    return btn;
  }

  function build() {
    if (overlay) return overlay;
    overlay = document.createElement('div');
    overlay.id = OVERLAY_ID;
    overlay.setAttribute('role', 'alertdialog');
    overlay.setAttribute('aria-live', 'assertive');
    overlay.style.cssText = [
      'position:fixed',
      'inset:0',
      'z-index:2147483000',
      'display:none',
      'align-items:center',
      'justify-content:center',
      'background:rgba(15,23,42,0.45)',
      'backdrop-filter:blur(6px)',
      'font-family:system-ui,-apple-system,sans-serif',
    ].join(';');

    var card = document.createElement('div');
    card.style.cssText = [
      'max-width:460px',
      'margin:24px',
      'padding:22px 24px',
      'border-radius:14px',
      'background:#fff',
      'box-shadow:0 18px 50px rgba(15,23,42,0.28)',
      'color:#0f172a',
    ].join(';');

    var title = document.createElement('div');
    title.id = 'hlabs-shell-title';
    title.style.cssText = 'font-size:16px;font-weight:600;margin-bottom:8px';
    title.textContent = t('shell.serverDownTitle', '本地服务已停止');

    var body = document.createElement('div');
    body.id = 'hlabs-shell-body';
    body.style.cssText = 'font-size:13px;line-height:1.6;color:#475569';

    var actions = document.createElement('div');
    actions.id = 'hlabs-shell-actions';
    actions.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;margin-top:16px';

    var restart = button(t('shell.restart', '重启服务'), function () {
      restart.disabled = true;
      restart.textContent = t('shell.restarting', '正在重启…');
      shell
        .restartServer()
        .then(function (result) {
          // A successful restart flips the state to ready and hides the overlay
          // via the broadcast; only surface an explicit failure here.
          if (result && result.ok === false) {
            throw new Error((result && result.error) || 'restart failed');
          }
        })
        .catch(function (err) {
          restart.disabled = false;
          restart.textContent = t('shell.restart', '重启服务');
          body.textContent =
            t('shell.restartFailed', '重启失败：') +
            (err && err.message ? err.message : String(err));
        });
    });

    actions.appendChild(restart);
    actions.appendChild(
      button(t('shell.openLogs', '打开日志'), function () {
        void shell.openLogs();
      })
    );
    actions.appendChild(
      button(t('shell.openData', '打开数据目录'), function () {
        void shell.openDataDir();
      })
    );

    card.appendChild(title);
    card.appendChild(body);
    card.appendChild(actions);
    overlay.appendChild(card);
    document.body.appendChild(overlay);
    return overlay;
  }

  function show(status) {
    var el = build();
    var body = el.querySelector('#hlabs-shell-body');
    var detail = status && status.error ? String(status.error) : '';
    body.textContent =
      t(
        'shell.serverDownBody',
        '应用窗口仍在，但负责对话的本地服务没有在运行。你的数据没有被删除——重启服务即可继续。'
      ) + (detail ? '\n\n' + detail : '');
    el.style.display = 'flex';
  }

  function hide() {
    if (overlay) overlay.style.display = 'none';
  }

  function apply(status) {
    if (!status || typeof status !== 'object') return;
    var next = status.state;
    // 'error' is terminal for the restart budget: the server gave up. Show the
    // recovery surface. 'stopped' only happens during shutdown, so ignore it.
    if (next === 'error') {
      if (lastState !== 'error') show(status);
    } else {
      hide();
    }
    lastState = next;
  }

  // A healthy fallback port is normal when the web app is running.
  // Main follows server origin changes. Only terminal failures block the UI.
  var receivedState = false;
  shell.onState(function (status) {
    receivedState = true;
    apply(status);
  });
  Promise.resolve(shell.getState())
    .then(function (status) {
      if (!receivedState) apply(status);
    })
    .catch(function () {
      /* the shell will broadcast anyway */
    });
})();
