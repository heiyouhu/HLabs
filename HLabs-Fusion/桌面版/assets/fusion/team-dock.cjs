// Staged into the native Agent Team browser plugin. The board and the child
// catalog are the only sources of tasks and people; portraits are local UI.
function teamDock(ctx, React, AgentsIcon, NS) {
  const names = [
    'Mia',
    'Ethan',
    'Zoe',
    'Arthur',
    'Iris',
    'Kai',
    'Nora',
    'Theo',
    'Chloe',
    'Max',
    'Ruby',
    'Finn',
    'Eva',
    'Noah',
    'Ada',
    'Felix',
    'Jade',
    'Eli',
    'Luna',
    'Oscar',
    'Aria',
    'Ryan',
    'Ella',
    'Hugo',
  ];
  const h = React.createElement;
  const kind = 'hlabs-team',
    key = '@hlabs/team';
  const label = () =>
    ctx.locale.bind(NS)('command.title').includes('智能') ? '智能体团队' : 'Agent team';
  const portrait = (index) => {
    const n = index < 9 ? index : index - 9;
    const size = index < 9 ? 3 : 4;
    return h('span', {
      className: 'hlt-face',
      'aria-hidden': true,
      style: {
        backgroundSize: size * 100 + '% ' + size * 100 + '%',
        backgroundPosition:
          ((n % size) * 100) / (size - 1) + '% ' + (Math.floor(n / size) * 100) / (size - 1) + '%',
        backgroundImage: 'url(/team/' + (size === 3 ? 'portraits' : 'portraits-extra') + '.png)',
      },
    });
  };
  const words = (t) => (zh, en) => (t('command.title').includes('智能') ? zh : en);
  const split = (task) => task.subject.match(/^【([^】]{1,40})】\s*(.+)$/u);
  const avatarListeners = new Set();
  let avatars = {};
  function subscribeAvatars(listener) {
    avatarListeners.add(listener);
    return () => avatarListeners.delete(listener);
  }
  function useIdentity(sessionKey) {
    const changes = React.useSyncExternalStore(subscribeAvatars, () => avatars);
    // Keep the same identity for existing sessions, independent of the task's role.
    let seed = 0;
    for (const c of sessionKey) seed = (seed * 31 + c.charCodeAt(0)) >>> 0;
    function displayName(index) {
      if (!index) return 'Leo';
      const cycle = Math.floor((index - 1) / names.length);
      return names[(seed + index - 1) % names.length] + (cycle ? String(cycle + 1) : '');
    }
    const storeKey = (id) => 'hlabs.avatar.' + (id === sessionKey ? 'lead' : id);
    function face(id, index) {
      const storage = storeKey(id);
      let value = changes[storage];
      try {
        value ??= parseInt(localStorage.getItem(storage), 10);
      } catch {}
      if (!Number.isInteger(value) || value < 0 || value > 24) {
        value = index === 0 ? 0 : 1 + ((seed + index - 1) % 24);
      }
      return portrait(value);
    }
    function changeFace(id, n) {
      const storage = storeKey(id);
      try {
        localStorage.setItem(storage, String(n));
      } catch {}
      avatars = { ...avatars, [storage]: n };
      for (const notify of avatarListeners) notify();
    }
    return { displayName, face, changeFace };
  }

  const canOpenMember = (entry) => entry.mode === 'continuable' || entry.mode === 'one-shot';
  function Conversations({ root, current, catalog, team, open, tr }) {
    const { displayName, face } = useIdentity(root);
    const bar = React.useRef(null);
    const selected = React.useRef(null);
    const [overflow, setOverflow] = React.useState(false);
    const [edges, setEdges] = React.useState({ first: true, last: false });
    const status = () => {
      const el = bar.current;
      if (!el) return;
      const first = el.scrollLeft < 1;
      const last = el.scrollLeft + el.clientWidth >= el.scrollWidth - 1;
      setEdges((prev) => (prev.first === first && prev.last === last ? prev : { first, last }));
    };
    React.useLayoutEffect(() => {
      const el = bar.current;
      const fit = () => {
        setOverflow(el.scrollWidth > el.parentElement.clientWidth + 1);
        status();
      };
      const observer = new ResizeObserver(fit);
      observer.observe(el.parentElement);
      observer.observe(el);
      fit();
      return () => observer.disconnect();
    }, [catalog.length]);
    React.useLayoutEffect(() => {
      const el = bar.current,
        btn = selected.current;
      if (!btn) return;
      const item = btn.getBoundingClientRect(),
        viewport = el.getBoundingClientRect();
      if (item.left < viewport.left || item.right > viewport.right)
        el.scrollLeft +=
          item.left < viewport.left ? item.left - viewport.left : item.right - viewport.right;
      status();
    }, [current, overflow, catalog.length]);
    function arrow(prev) {
      return h(
        'button',
        {
          className: 'hlt-scroll',
          type: 'button',
          disabled: prev ? edges.first : edges.last,
          'aria-label': prev
            ? tr('向左查看更多成员', 'Show previous members')
            : tr('向右查看更多成员', 'Show next members'),
          onClick: () => bar.current.scrollBy({ left: (prev ? -1 : 1) * bar.current.clientWidth }),
        },
        h(
          'svg',
          {
            width: 14,
            height: 14,
            viewBox: '0 0 16 16',
            fill: 'none',
            stroke: 'currentColor',
            strokeWidth: 1.5,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
          },
          h('path', { d: prev ? 'M10 3 5 8l5 5' : 'M6 3l5 5-5 5' })
        )
      );
    }
    function item(entry, index) {
      if (entry && !canOpenMember(entry)) return null;
      const id = entry?.id ?? root;
      const name = displayName(index);
      const active = id === current;
      const task =
        entry && team.tasks?.find((task) => task.ownerId === id && task.status !== 'deleted');
      const role = entry
        ? (task && split(task)?.[1]) || entry.label || entry.name
        : tr('团队负责人 · 主会话', 'Team lead · Main session');
      const title = [name, role].filter(Boolean).join(' · ');
      return h(
        'button',
        {
          key: id,
          className: 'hlt-talk',
          type: 'button',
          ref: active ? selected : null,
          title,
          'aria-label': title,
          'aria-current': active ? 'page' : undefined,
          onClick: () => {
            if (!active) open(root, entry);
          },
        },
        face(id, index),
        name
      );
    }
    return h(
      'nav',
      { className: 'hlt-switch', 'aria-label': tr('团队工作会话', 'Team conversations') },
      overflow && arrow(true),
      h(
        'div',
        { className: 'hlt-track', ref: bar, onScroll: status },
        item(null, 0),
        ...catalog.map((entry, i) => item(entry, i + 1))
      ),
      overflow && arrow(false)
    );
  }
  function TeamSessions({ useSession, useSessions, useProjection, sessionKey, open, refresh, t }) {
    const address = useSession((s) => s.subagent?.address);
    const root = address?.parentSessionId ?? sessionKey;
    const parent = useSessions((s) => (address ? s.projectionsBySession[root] : undefined));
    const localTeam = useProjection('agentTeam');
    const localCatalog = useProjection('subagentCatalog');
    React.useEffect(() => {
      if (address && (!parent || parent.state === 'idle')) refresh(root);
    }, [root, !!address, parent?.state]);
    const team = address ? parent?.values.agentTeam : localTeam;
    const catalog = address ? parent?.values.subagentCatalog : localCatalog;
    if (!team?.enabled || !catalog?.some(canOpenMember)) return null;
    return h(Conversations, {
      root,
      current: address?.childSessionId ?? sessionKey,
      catalog,
      team,
      open,
      tr: words(t),
    });
  }
  function Panel({ useProjection, useSession, t, openMember, sessionKey }) {
    const team = useProjection('agentTeam');
    const catalog = useProjection('subagentCatalog') || [];
    const running = useSession((s) => s.running);
    const child = useSession((s) => s.subagent !== null);
    const tr = words(t);
    const [editing, edit] = React.useState(null);
    const tasks = (team?.tasks || []).filter((s) => s.status !== 'deleted');
    const count = tasks.filter((s) => s.status === 'completed').length;
    const unclaimed = tasks.filter(
      (task) => !catalog.some((s) => s.id === task.ownerId) && task.ownerId !== sessionKey
    );
    const { displayName, face, changeFace } = useIdentity(sessionKey);
    const lead = tr('团队负责人', 'Team lead');
    function avatar(id, index) {
      return h(
        'button',
        {
          type: 'button',
          className: 'hlt-photo',
          title: tr('更换头像', 'Change avatar'),
          'aria-label': tr('更换头像', 'Change avatar'),
          'aria-expanded': editing === id,
          onClick: () => edit(editing === id ? null : id),
        },
        face(id, index)
      );
    }
    function picker(id) {
      if (editing !== id) return null;
      return h(
        'div',
        {
          className: 'hlt-picker',
          onKeyDown: (e) => {
            if (e.key === 'Escape') {
              e.stopPropagation();
              edit(null);
            }
          },
        },
        Array.from({ length: 25 }, (_, n) =>
          h(
            'button',
            {
              key: n,
              type: 'button',
              'aria-label': tr('头像 ', 'Avatar ') + (n + 1),
              onClick: () => {
                changeFace(id, n);
                edit(null);
              },
            },
            portrait(n)
          )
        )
      );
    }
    function taskRow(task) {
      const parts = split(task);
      const blocked = task.status === 'pending' && !task.ready;
      return h(
        'details',
        { key: task.id, className: 'hlt-job', 'data-state': task.status },
        h(
          'summary',
          null,
          h('span', null, parts?.[2] || task.subject),
          h('small', null, blocked ? tr('等待前置任务', 'Blocked') : t('status.' + task.status))
        ),
        h('div', null, task.description),
        task.blockedBy.length > 0 &&
          h(
            'div',
            null,
            tr('依赖 · ', 'Needs · '),
            task.blockedBy.map((id) => tasks.find((s) => s.id === id)?.subject || id).join(' / ')
          ),
        task.writeScopes.length > 0 &&
          h('div', null, tr('写入 · ', 'Writes · '), task.writeScopes.join(', ')),
        task.writeScopeWarnings.length > 0 &&
          h('div', { role: 'alert' }, task.writeScopeWarnings.join(', '))
      );
    }
    function person(member, index) {
      const id = member?.id ?? sessionKey;
      const owned = tasks.filter((task) => task.ownerId === id);
      const role = member
        ? split(owned[0] || { subject: '' })?.[1] ||
          member.label ||
          member.name ||
          tr('协作者', 'Specialist')
        : 'Leo';
      const subtitle = member ? role : lead;
      const canOpen = member && canOpenMember(member);
      return h(
        'section',
        { key: id, className: 'hlt-person' },
        h(
          'div',
          { className: 'hlt-row' },
          avatar(id, index),
          h(
            canOpen ? 'button' : 'div',
            canOpen
              ? {
                  type: 'button',
                  className: 'hlt-identity',
                  onClick: () => openMember(member),
                  title: tr('打开成员会话', 'Open conversation'),
                }
              : { className: 'hlt-identity' },
            h('span', null, h('strong', null, displayName(index)), h('small', null, subtitle)),
            canOpen && h('i', { 'aria-hidden': true }),
            !member &&
              h(
                'small',
                { className: 'hlt-presence', 'data-live': !!running },
                running ? tr('工作中', 'Active') : tr('待命', 'Ready')
              )
          )
        ),
        picker(id),
        ...owned.map(taskRow)
      );
    }
    const guide = (message) =>
      h(
        'div',
        { className: 'hlt-welcome' },
        h('div', { 'aria-hidden': true }, portrait(10), portrait(11), portrait(12)),
        h('strong', null, message),
        h(
          'p',
          null,
          child
            ? tr('回到主会话查看完整团队。', 'Open the parent session for the full roster.')
            : team?.enabled
              ? tr(
                  '在对话中描述目标，Leo 会拆解任务，按需邀请专家。',
                  'Describe your goal. Leo will plan the work and recruit specialists.'
                )
              : tr(
                  '在输入框下方点击模型名称，开启「智能体团队协作」。',
                  'Enable Agent team in the model menu below the composer.'
                )
        )
      );
    return h(
      'div',
      { className: 'hlt-panel' },
      child || !team?.enabled
        ? guide(
            child ? tr('成员会话', 'Specialist session') : tr('开启团队协作', 'Enable teamwork')
          )
        : h(
            React.Fragment,
            null,
            h(
              'div',
              { className: 'hlt-top' },
              h('strong', null, tr('团队成员', 'Members')),
              h('span', null, catalog.length + 1),
              tasks.length > 0 &&
                h('small', null, tr('已完成 ', 'Completed '), count, ' / ', tasks.length)
            ),
            tasks.length > 0 &&
              h('progress', {
                max: tasks.length,
                value: count,
                'aria-label': tr('任务进度', 'Task progress'),
              }),
            team.failure && h('div', { role: 'alert' }, team.failure),
            person(null, 0),
            ...catalog.map((member, i) => person(member, i + 1)),
            !tasks.length &&
              !catalog.length &&
              guide(
                running
                  ? tr('正在分析任务', 'Analyzing request')
                  : tr('按任务自动组队', 'A team for your task')
              ),
            unclaimed.length > 0 &&
              h(
                'section',
                { className: 'hlt-unassigned' },
                h('strong', null, tr('其他任务', 'Other tasks')),
                ...unclaimed.map(taskRow)
              )
          )
    );
  }
  ctx.inject(['sidebarRightTabs', 'sidebarRight', 'uiWorkspace', 'sessions'], (scope) => {
    const sidebar = scope.sidebarRight;
    const launch = (sessionId) => {
      scope.get('layout')?.panels?.initialTeamWidth?.();
      return sidebar.openTabIn(sessionId, kind);
    };
    scope.effect(
      () =>
        scope.sidebarRightTabs.register({
          id: key,
          kind,
          title: label,
          guide: [
            {
              id: 'team',
              order: 15,
              icon: AgentsIcon,
              title: label,
              description: () =>
                label() === '智能体团队'
                  ? '查看成员、分工与进度'
                  : 'View people, assignments and progress',
            },
          ],
        }),
      'HLabs Team tab'
    );
    function slot(name, definition, component) {
      scope.effect(
        () =>
          scope.slots.inject(name, () =>
            scope.slots.register({ name, locale: NS, ...definition }, component)
          ),
        name + ': HLabs team'
      );
    }
    const open = (root, entry) =>
      scope.uiWorkspace.openSession(
        entry
          ? {
              parentSessionId: root,
              childSessionId: entry.id,
              mode: entry.mode,
            }
          : root
      );
    slot(
      'conversation.session.header.utilities',
      {
        id: kind + '-sessions',
        order: -100,
        inject: (sessionKey) => ({
          sessionKey,
          open,
          refresh: (root) => scope.sessions.refreshProjections(root).catch(() => {}),
        }),
      },
      TeamSessions
    );
    slot(
      'sidebar.right.pane.tab',
      {
        key,
        inject: (sessionId) => ({
          sessionKey: sessionId,
          openMember: (entry) => open(sessionId, entry),
        }),
      },
      Panel
    );
    const inject = (sessionId) => ({ showTeam: () => launch(sessionId), sessionKey: sessionId });
    slot(
      'conversation.session.header.utilities',
      { id: kind, order: -11, inject },
      function TeamButton({ useProjection, useSession, showTeam }) {
        const enabled = useProjection('agentTeam', (team) => team?.enabled === true);
        const child = useSession((s) => s.subagent !== null);
        return enabled && !child
          ? h(
              'button',
              {
                className: 'hlt-open',
                type: 'button',
                onClick: showTeam,
                title: label(),
                'aria-label': label(),
              },
              h(AgentsIcon, { size: 17 })
            )
          : null;
      }
    );
    // The composer also exists in blank sessions where header utilities are hidden.
    // One reveal per activation. Collapsing or switching tabs is always respected.
    const seen = new Set();
    slot(
      'conversation.input.dock',
      { id: kind, order: 12, inject },
      function TeamVisibility({ useProjection, useSession, sessionKey }) {
        const enabled = useProjection('agentTeam', (team) => team?.enabled);
        const child = useSession((s) => s.subagent !== null);
        React.useEffect(() => {
          if (child || enabled === undefined) return;
          if (!enabled) {
            if (seen.delete(sessionKey))
              for (const tab of sidebar.tabsIn(sessionKey))
                if (tab.kind === kind) sidebar.closeIn(sessionKey, tab.id);
            return;
          }
          if (seen.has(sessionKey) || window.innerWidth < 920) return;
          let timer,
            attempts = 0;
          const reveal = () => {
            if (seen.has(sessionKey)) return;
            // A restored session may already have another active sidebar page.
            const tabs = sidebar.tabsIn(sessionKey);
            if (
              tabs.some((tab) => tab.kind !== kind && tab.kind !== 'guide') ||
              launch(sessionKey) !== undefined
            ) {
              seen.add(sessionKey);
            } else if (++attempts < 8) timer = setTimeout(reveal, 100);
          };
          timer = setTimeout(reveal, 80);
          return () => clearTimeout(timer);
        }, [sessionKey, child, enabled]);
        return null;
      }
    );
  });
}
module.exports = teamDock;
