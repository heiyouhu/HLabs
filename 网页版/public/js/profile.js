// Local profile shared by the conversation and Code workspaces.
(() => {
  'use strict';
  const icons = {
    user: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M15.5 9a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0M5.5 19c1-6 12-6 13 0',
    sliders: 'M3 7h5m4 0h9M3 17h9m4 0h5M8 4h4v6H8zM12 14h4v6h-4z',
    settings: 'M12 2 4 6v9l8 7 8-7V6zM15 11a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
    edit: 'M3 21l1-5L17 3q1-1 3 1t1 3L8 20zM14 6l4 4',
    back: 'M20 12H4m7-7-7 7 7 7',
    lock: 'M7 10V7a5 5 0 0 1 10 0v3M5 10h14q2 0 2 2v7q0 2-2 2H5q-2 0-2-2v-7q0-2 2-2M12 14v3',
    share: 'M12 15V2m-5 5 5-5 5 5M4 12v7q0 2 2 2h12q2 0 2-2v-7',
    web: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M2 12h20M12 2c-6 5-6 15 0 20 6-5 6-15 0-20',
    search: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0M15 15l6 6',
    add: 'M5 12h14M12 5v14',
    close: 'M6 6l12 12M18 6 6 18',
  };
  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  }
  function icon(name) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(svg.namespaceURI, 'path');
    path.setAttribute('d', icons[name]);
    svg.append(path);
    return svg;
  }
  function button(text, action, glyph, cls = '') {
    const node = el('button', cls);
    node.type = 'button';
    if (glyph) node.append(icon(glyph));
    if (text) node.append(text);
    node.onclick = action;
    return node;
  }
  function field(label, value, max) {
    const wrap = el('label', 'hp-field', label);
    const input = el(max > 100 ? 'textarea' : 'input');
    input.value = value || '';
    input.maxLength = max;
    wrap.append(input);
    return { wrap, input };
  }
  const colors = ['#b49052', '#cb570b', '#4975ad', '#237d6d', '#805ab4', '#b9506f'];
  function safeLink(raw) {
    try {
      const url = new URL(raw);
      if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url;
    } catch {
      /* incomplete URL */
    }
    return null;
  }
  function avatar(name, card) {
    const parts = name.trim().split(/\s+/);
    const letters =
      parts.length > 1
        ? [Array.from(parts[0])[0], Array.from(parts.at(-1))[0]]
        : Array.from(name).slice(0, 2);
    const node = el('span', 'hp-avatar', letters.join('').toUpperCase());
    node.style.backgroundColor = colors.includes(card.color) ? card.color : colors[0];
    node.setAttribute('aria-hidden', 'true');
    if (/^data:image\/jpeg;base64,/.test(card.avatar)) {
      const img = el('img');
      img.alt = '';
      img.src = card.avatar;
      node.replaceChildren(img);
    }
    return node;
  }
  async function thumbnail(file) {
    if (!/^image\/(jpeg|png|webp)$/.test(file.type) || file.size > 10 * 1024 * 1024)
      throw Error('请选择 10 MB 以内的 JPG、PNG 或 WebP 图片');
    const photo = await createImageBitmap(file);
    const size = Math.min(photo.width, photo.height);
    const canvas = el('canvas');
    canvas.width = canvas.height = 256;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, 256, 256);
    ctx.drawImage(
      photo,
      (photo.width - size) / 2,
      (photo.height - size) / 2,
      size,
      size,
      0,
      0,
      256,
      256
    );
    photo.close();
    return canvas.toDataURL('image/jpeg', 0.88);
  }
  function editor(title) {
    const dialog = el('dialog', 'hp hp-editor');
    const form = el('form');
    const error = el('p', 'hp-error');
    error.setAttribute('role', 'alert');
    const actions = el('footer');
    const save = el('button', 'hp-primary', '保存');
    save.type = 'submit';
    actions.append(
      button('取消', () => dialog.close()),
      save
    );
    form.append(el('h2', null, title));
    dialog.append(form);
    document.body.append(dialog);
    dialog.onclose = () => dialog.remove();
    dialog.addEventListener('keydown', (event) => event.stopPropagation());
    const show = (submit) => {
      form.append(error, actions);
      form.onsubmit = async (event) => {
        event.preventDefault();
        save.disabled = true;
        try {
          await submit();
          dialog.close();
        } catch (e) {
          error.textContent = e.message || '保存失败，请重试';
        } finally {
          save.disabled = false;
        }
      };
      dialog.showModal();
    };
    return { form, show, error, save, actions, dialog };
  }

  const dayKey = (date) =>
    [
      date.getFullYear(),
      String(date.getMonth() + 1).padStart(2, '0'),
      String(date.getDate()).padStart(2, '0'),
    ].join('-');
  const amount = (n) => Math.max(0, Number(n) || 0);
  const tokens = (u) =>
    amount(u?.total_tokens) || amount(u?.prompt_tokens) + amount(u?.completion_tokens);
  const compact = (n) =>
    new Intl.NumberFormat('zh-CN', { notation: 'compact', maximumFractionDigits: 1 }).format(n);
  function duration(ms) {
    if (!ms) return '—';
    const seconds = Math.max(1, Math.round(ms / 1000));
    return [
      seconds >= 3600 ? Math.floor(seconds / 3600) + '小时' : '',
      seconds >= 60 ? (Math.floor(seconds / 60) % 60) + '分' : '',
      (seconds % 60) + '秒',
    ].join('');
  }
  async function activity() {
    const store = window.HLabsStorage;
    const codeUsage = fetch('/api/dsh/usage', {
      headers: window.HLabsUtils?.authHeaders?.() || {},
      cache: 'no-store',
      signal: AbortSignal.timeout(8000),
    })
      .then((res) => (res.ok ? res.json() : null))
      .catch(() => null);
    const runs = await store.listRuns();
    const counted = new Set();
    const times = new Map(runs.map((r) => [r.id, r.startedAt || r.createdAt]));
    const daily = new Map();
    let longest = 0,
      chatTotal = 0,
      codeTotal = 0;
    function add(key, n) {
      if (n > 0) daily.set(key, (daily.get(key) || 0) + n);
    }
    // A branch may repeat earlier assistant messages with the same run ID.
    // Only count usage reported on retained messages, once per response.
    await store.visitConversationUsage((msg, fallback) => {
      const id = msg.runId || msg.id;
      if (id && counted.has(id)) return;
      if (id && tokens(msg.usage)) counted.add(id);
      const date = new Date(times.get(msg.runId) || msg.createdAt || fallback);
      const n = tokens(msg.usage);
      if (Number.isFinite(date.getTime())) add(dayKey(date), n);
      chatTotal += n;
      longest = Math.max(longest, amount(msg.durationMs));
    });
    const code = await codeUsage;
    for (const row of code?.series || []) {
      const n = amount(row.inputTokens) + amount(row.outputTokens);
      codeTotal += n;
      add(row.date, n);
    }
    const days = [...daily.keys()].sort();
    let peak = 0,
      best = 0,
      streak = 0,
      previous;
    for (const key of days) {
      const day = Date.parse(key) / 86400000;
      streak = day === previous + 1 ? streak + 1 : 1;
      previous = day;
      best = Math.max(best, streak);
      peak = Math.max(peak, daily.get(key));
    }
    if (Date.parse(dayKey(new Date())) / 86400000 - previous > 1) streak = 0;
    return {
      daily,
      total: chatTotal + codeTotal,
      chatTotal,
      codeTotal,
      peak,
      longest,
      best,
      streak,
      code: code?.available,
    };
  }
  function renderActivity(stats, chart, data) {
    const { daily, total, peak, longest, best, streak } = data;
    stats.replaceChildren();
    const breakdown = el('div', 'hp-usage');
    const fmt = (n) => n.toLocaleString('zh-CN');
    breakdown.append(
      el('span', null, '对话 ' + fmt(data.chatTotal)),
      el('span', null, data.code ? 'Code ' + fmt(data.codeTotal) : 'Code 暂无可用统计'),
      el('span', null, '合计 ' + fmt(total) + ' Token')
    );
    stats.after(breakdown);
    for (const [value, label] of [
      [compact(total), '累计 Token 数'],
      [compact(peak), '单日 Token 峰值'],
      [duration(longest), '最长任务用时'],
      [best + ' 天', '最长连续天数'],
      [streak + ' 天', '当前连续天数'],
    ]) {
      const item = el('div');
      item.append(el('strong', null, value), el('span', null, label));
      stats.append(item);
    }
    const row = el('header');
    const year = el('select');
    year.setAttribute('aria-label', '活动年份');
    const now = new Date();
    const years = new Set([
      now.getFullYear(),
      ...Array.from(daily.keys(), (key) => Number(key.slice(0, 4))),
    ]);
    for (const y of [...years].sort((a, b) => b - a)) year.add(new Option(y + ' 年', String(y)));
    row.append(el('h2', null, 'Token 活动'), year);
    const grid = el('div', 'hp-grid'),
      months = el('div', 'hp-months'),
      detail = el('p', 'hp-note');
    const labels = ['每天', '每周', '累计总量'];
    let mode = 0;
    const tabs = labels.map((label, i) =>
      button(label, () => {
        mode = i;
        draw();
      })
    );
    row.append(...tabs);
    chart.append(
      row,
      grid,
      months,
      detail,
      el(
        'p',
        'hp-note',
        '按保留的对话和 Code 会话中已记录的 Token 汇总，包含缓存用量。未返回用量的回复不计入。'
      ),
      el(
        'p',
        'hp-note',
        data.code
          ? 'Code 用量按会话最后活跃日计入，任务时长来自对话记录。'
          : '仅显示对话用量，未读取到 Code 统计。'
      )
    );
    year.onchange = draw;
    function draw() {
      tabs.forEach((tab, i) => tab.setAttribute('aria-pressed', String(mode === i)));
      const y = Number(year.value);
      const offset = (new Date(y, 0, 1).getDay() + 6) % 7;
      const cells = [],
        weeks = [],
        starts = [];
      let sum = 0;
      for (let i = 0; ; i++) {
        const date = new Date(y, 0, i + 1);
        if (date.getFullYear() !== y) break;
        const key = dayKey(date),
          week = Math.floor((i + offset) / 7);
        if (date.getDate() === 1) starts.push(week);
        const n = daily.get(key) || 0;
        sum += n;
        weeks[week] ??= { label: key + ' 所在周', value: 0 };
        weeks[week].value += n;
        if (date <= now)
          cells.push({ label: key + (mode === 2 ? ' 年内累计' : ''), value: mode === 2 ? sum : n });
      }
      const items = mode === 1 ? weeks.slice(0, Math.ceil((cells.length + offset) / 7)) : cells;
      const max = Math.max(1, ...items.map((v) => v.value));
      grid.classList.toggle('hp-week', mode === 1);
      grid.style.gridTemplateColumns = months.style.gridTemplateColumns =
        'repeat(' + weeks.length + ',minmax(0,1fr))';
      grid.replaceChildren();
      months.replaceChildren();
      const summary = y + ' 年共 ' + sum.toLocaleString() + ' Token';
      detail.textContent = summary;
      grid.onpointerleave = () => {
        detail.textContent = summary;
      };
      items.forEach(({ label, value }, index) => {
        const cell = el('i');
        if (!index && mode !== 1) cell.style.gridRowStart = String(offset + 1);
        cell.title = label + ' · ' + value.toLocaleString() + ' Token';
        cell.onpointerenter = () => {
          detail.textContent = cell.title;
        };
        if (value) cell.dataset.level = String(Math.ceil(Math.sqrt(value / max) * 4));
        if (mode === 1) cell.style.height = Math.max(3, (value / max) * 100) + '%';
        grid.append(cell);
      });
      starts.forEach((start, i) => {
        const month = el('span', null, i + 1 + '月');
        month.style.gridColumn = start + 1 + ' / span 3';
        months.append(month);
      });
    }
    draw();
  }

  async function mount({
    code = false,
    closeMobileSidebar,
    openSettingsModal,
    onProfileChange,
  } = {}) {
    const store = window.HLabsStorage;
    const settings = await store.getSettings(['profile', 'profileCard']);
    let profile = settings.profile || {},
      card = settings.profileCard || {};
    let page, menu, resize;
    const name = () => String(profile.nickname || 'HLabs').trim() || 'HLabs';
    const handle = () =>
      card.handle ||
      name()
        .toLowerCase()
        .replace(/[^\p{L}\p{N}_-]+/gu, '') ||
      'hlabs';
    const works = () =>
      Array.isArray(card.works) ? card.works.filter((w) => w && safeLink(w.url)) : [];
    const trigger = button('', toggleMenu, null, 'hp hp-trigger');
    trigger.title = '个人资料与设置';
    trigger.setAttribute('aria-expanded', 'false');
    function refresh(value) {
      profile = value || {};
      trigger.replaceChildren(avatar(name(), card), el('span', 'hp-name', name()));
    }
    window.HLabsProfile.refresh = refresh;
    refresh(profile);
    const sidebar = () =>
      document.querySelector(code ? "#root [class$='_sidebarCol']" : '#sidebar');
    function attach() {
      if (trigger.isConnected) return;
      const foot = sidebar()?.querySelector(code ? "[class$='_footArea']" : '.sidebar-footer-row');
      if (foot)
        foot.insertBefore(
          trigger,
          code ? foot.querySelector(":scope > [class$='_settingsArea']") : foot.firstChild
        );
    }
    attach();
    if (code)
      new MutationObserver(attach).observe(document.getElementById('root') || document.body, {
        subtree: true,
        childList: true,
      });
    function hideMenu() {
      menu?.remove();
      menu = null;
      trigger.setAttribute('aria-expanded', 'false');
    }
    function close() {
      hideMenu();
      resize?.disconnect();
      page?.remove();
      page = null;
    }
    function settingsPanel(panel) {
      close();
      closeMobileSidebar?.();
      if (code) location.href = '/#code-' + (panel || 'settings');
      else openSettingsModal(panel);
    }
    function toggleMenu() {
      if (menu) {
        hideMenu();
        return;
      }
      menu = el('div', 'hp hp-menu');
      const identity = button('', open, null, 'hp-id');
      const info = el('span');
      info.append(el('strong', null, name()), el('small', null, '@' + handle()));
      identity.append(avatar(name(), card), info);
      menu.append(
        identity,
        el('hr'),
        button('个人资料', open, 'user'),
        button('个性化', () => settingsPanel('personalization'), 'sliders'),
        button('模型配置', () => settingsPanel('models'), 'sliders'),
        button('设置', () => settingsPanel(), 'settings')
      );
      document.body.append(menu);
      const rect = trigger.getBoundingClientRect();
      menu.style.left = Math.max(8, Math.min(rect.left, innerWidth - menu.offsetWidth - 8)) + 'px';
      menu.style.bottom = Math.max(8, innerHeight - rect.top + 6) + 'px';
      trigger.setAttribute('aria-expanded', 'true');
      identity.focus({ preventScroll: true });
    }
    document.addEventListener(
      'pointerdown',
      (event) => {
        if (trigger.contains(event.target) || menu?.contains(event.target)) return;
        if (menu) hideMenu();
        if (page && sidebar()?.contains(event.target)) close();
      },
      true
    );
    document.addEventListener(
      'keydown',
      (event) => {
        if (
          event.key !== 'Escape' ||
          (!menu && !page) ||
          document.querySelector('.hp-editor[open]')
        )
          return;
        event.stopPropagation();
        if (menu) hideMenu();
        else close();
        trigger.focus({ preventScroll: true });
      },
      true
    );
    function align() {
      if (!page) return;
      const right = sidebar()?.getBoundingClientRect().right || 0;
      page.style.left = (innerWidth < 761 ? 0 : Math.max(0, right)) + 'px';
    }
    window.addEventListener('resize', () => {
      hideMenu();
      align();
    });
    async function saveCard(next) {
      await store.setSetting('profileCard', next);
      card = next;
      refresh(profile);
    }
    function editProfile(done) {
      const { form, show, error, save } = editor('编辑个人资料');
      const nickname = field('昵称', name(), 80);
      nickname.input.required = true;
      const id = field('用户名', handle().slice(0, 40), 40);
      const bio = field('简介', card.bio, 180);
      bio.input.placeholder = '简单介绍一下自己';
      const draft = { ...card };
      const preview = el('div', 'hp-preview');
      const picker = el('div', 'hp-colors');
      function paint() {
        preview.replaceChildren(avatar(nickname.input.value.trim() || name(), draft));
        [...picker.children].forEach((b, i) =>
          b.setAttribute(
            'aria-pressed',
            String(!draft.avatar && (draft.color || colors[0]) === colors[i])
          )
        );
      }
      colors.forEach((color, i) => {
        const b = button('', () => {
          draft.color = color;
          delete draft.avatar;
          paint();
        });
        b.style.backgroundColor = color;
        b.setAttribute(
          'aria-label',
          ['金色', '橙色', '蓝色', '绿色', '紫色', '玫红色'][i] + '字母头像'
        );
        picker.append(b);
      });
      const file = el('input');
      file.type = 'file';
      file.accept = 'image/jpeg,image/png,image/webp';
      file.hidden = true;
      file.onchange = async () => {
        if (!file.files[0]) return;
        save.disabled = true;
        error.textContent = '';
        try {
          draft.avatar = await thumbnail(file.files[0]);
          paint();
        } catch (e) {
          error.textContent = e.message;
        } finally {
          save.disabled = false;
          file.value = '';
        }
      };
      nickname.input.oninput = paint;
      paint();
      form.append(
        preview,
        file,
        button('更换头像', () => file.click(), null, 'hp-change'),
        picker,
        nickname.wrap,
        id.wrap,
        bio.wrap,
        el('p', 'hp-note', '昵称与个性化设置共用，其他资料仅保存在本机。')
      );
      show(async () => {
        const value = nickname.input.value.trim();
        const slug = id.input.value.trim().replace(/^@/, '');
        if (!value) throw Error('请填写昵称');
        if (!/^[\p{L}\p{N}_-]{1,40}$/u.test(slug))
          throw Error('用户名可包含文字、数字、短横线或下划线');
        const updated = { ...(await store.getSetting('profile', {})), nickname: value };
        await store.setSetting('profile', updated);
        profile = updated;
        onProfileChange?.(updated);
        await saveCard({ ...draft, handle: slug, bio: bio.input.value.trim() });
        done();
      });
    }
    function editWork(work, done) {
      const { form, show, actions, dialog, error } = editor(work ? '编辑作品' : '添加作品');
      const title = field('作品名称', work?.title, 70);
      const url = field('网站链接', work?.url, 2048);
      url.input.placeholder = 'https://';
      url.input.required = true;
      form.append(title.wrap, url.wrap);
      if (work)
        actions.prepend(
          button(
            '移除作品',
            async () => {
              try {
                await saveCard({ ...card, works: works().filter((item) => item !== work) });
                dialog.close();
                done();
              } catch {
                error.textContent = '无法移除作品，请重试';
              }
            },
            null,
            'hp-remove'
          )
        );
      show(async () => {
        const link = safeLink(url.input.value.trim());
        if (!link) throw Error('请输入以 https:// 或 http:// 开头的完整网站地址');
        const next = { title: title.input.value.trim() || link.hostname, url: link.href };
        const list = works();
        if (work) list[list.indexOf(work)] = next;
        else list.push(next);
        await saveCard({ ...card, works: list });
        done();
      });
    }
    function open() {
      close();
      closeMobileSidebar?.();
      const view = el('section', 'hp hp-page');
      page = view;
      view.setAttribute('aria-label', '个人资料');
      const bar = el('header', 'hp-bar');
      const back = button(
        '',
        () => {
          close();
          trigger.focus();
        },
        'back'
      );
      back.setAttribute('aria-label', '返回工作区');
      const search = el('label', 'hp-search');
      const query = el('input');
      query.type = 'search';
      query.placeholder = '搜索作品';
      query.setAttribute('aria-label', '搜索作品');
      search.append(icon('search'), query);
      const privacy = el('span', 'hp-lock', '私有');
      privacy.prepend(icon('lock'));
      const share = button(
        '分享',
        async () => {
          const text = [
            name() + '  @' + handle(),
            card.bio,
            ...works().map((w) => w.title + ' ' + w.url),
          ]
            .filter(Boolean)
            .join('\n');
          try {
            await navigator.clipboard.writeText(text);
            share.lastChild.textContent = '已复制';
            setTimeout(() => {
              share.lastChild.textContent = '分享';
            }, 1800);
          } catch {
            window.prompt('复制个人资料', text);
          }
        },
        'share'
      );
      share.title = '复制昵称、用户名、简介和作品链接';
      bar.append(
        back,
        search,
        button('编辑', () => editProfile(paint), 'edit'),
        privacy,
        share
      );
      const body = el('div', 'hp-body');
      const hero = el('div', 'hp-hero');
      const stats = el('div', 'hp-stats', '正在读取用量…');
      const featured = el('section', 'hp-featured');
      const chart = el('section', 'hp-chart');
      body.append(hero, stats, featured, chart);
      view.append(bar, body);
      function paint() {
        hero.replaceChildren(
          avatar(name(), card),
          el('h1', null, name()),
          el('p', null, '@' + handle())
        );
        if (card.bio) hero.append(el('p', 'hp-bio', card.bio));
        const header = el('header');
        const add = () =>
          editWork(null, () => {
            query.value = '';
            paint();
          });
        header.append(el('h2', null, '精选作品'));
        featured.replaceChildren(header);
        const list = works();
        if (!list.length) {
          const empty = el('div', 'hp-empty');
          const art = el('div', 'hp-art');
          const front = el('span', null, 'www');
          front.prepend(icon('web'));
          art.append(el('span'), el('span'), front);
          empty.append(
            art,
            el('p', null, '在你的个人资料中展示网站或作品'),
            button('添加作品', add)
          );
          featured.append(empty);
          return;
        }
        header.append(button('添加作品', add, 'add'));
        const results = list.filter((w) =>
          (w.title + ' ' + w.url).toLowerCase().includes(query.value.toLowerCase().trim())
        );
        if (!results.length) featured.append(el('p', 'hp-note', '没有匹配的作品'));
        for (const work of results) {
          const row = el('div', 'hp-work');
          const a = el('a', null, work.title);
          a.href = work.url;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          a.append(el('small', null, safeLink(work.url).host));
          const edit = button('', () => editWork(work, paint), 'edit');
          edit.setAttribute('aria-label', '编辑作品 ' + work.title);
          row.append(icon('web'), a, edit);
          featured.append(row);
        }
      }
      query.oninput = paint;
      query.onkeydown = (event) => {
        if (event.key === 'Enter') featured.scrollIntoView({ block: 'center' });
      };
      paint();
      document.body.append(view);
      align();
      resize = new ResizeObserver(align);
      if (sidebar()) resize.observe(sidebar());
      back.focus({ preventScroll: true });
      activity()
        .then((data) => {
          if (view.isConnected) renderActivity(stats, chart, data);
        })
        .catch(() => {
          stats.textContent = '暂时无法读取本机用量';
        });
    }
  }
  window.HLabsProfile = { mount };
})();
