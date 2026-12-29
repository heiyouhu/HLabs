// Stage the published DSH package, keeping the HLabs launcher and its local UI.
// Usage: node scripts/adapt-harness.mjs <npm install directory> <Node 24 binary>
import fs from 'node:fs';
import { installSharedModels } from './adapt-shared-models.mjs';
import path from 'node:path';
import { createRequire } from 'node:module';
const root = path.resolve(process.argv[2]);
const modules = path.join(root, 'node_modules/@deepseek-ai');
const cli = JSON.parse(fs.readFileSync(path.join(modules, 'dsh/package.json')));
if (cli.version !== '0.4.0-rc.1') throw Error('Review Harness integration for ' + cli.version);
const require = createRequire(import.meta.url);
const localStage = '../../桌面版/assets/fusion/stage.cjs';
const stage = require(
  fs.existsSync(path.resolve(import.meta.dirname, localStage))
    ? localStage
    : '../../HLabs-Fusion/桌面版/assets/fusion/stage.cjs'
);
stage(root);
function adapt(pkg, entry, pairs) {
  const file = path.join(modules, pkg, 'lib', entry);
  let source = fs.readFileSync(file, 'utf8');
  if (source.slice(0,100).includes('// HLabs 0.4 integration')) return;
  for (const [needle, replacement] of pairs) {
    if (source.split(needle).length !== 2) throw Error('Unexpected ' + pkg + ': ' + needle);
    source = source.replace(needle, () => replacement);
  }
  fs.writeFileSync(file, '// HLabs 0.4 integration\n' + source);
}

// Uses only the effort choices published by the selected provider. Retain the
// upstream drill-down and submit through the same store as its radio options.
function HLabsEffort({ react, choices, current, busy, change, label }) {
  const [preview, setPreview] = react.useState(null);
  const drag = react.useRef(false);
  const index = choices.findIndex((choice) => choice.effort === current);
  if (choices.length < 2 || index < 0) return null;
  const level = Math.min(preview ?? index, choices.length - 1);
  const commit = (target) => {
    const next = choices[target.valueAsNumber];
    setPreview(null);
    if (!busy && next && next.effort !== current) change(next.effort);
  };
  const h = react.createElement;
  return h(
    'label',
    { className: 'depth-scale' + (level === choices.length - 1 ? ' at-maximum' : '') },
    h('span', null, label),
    h('input', {
      type: 'range',
      min: 0,
      max: choices.length - 1,
      value: level,
      'aria-valuetext': choices[level].label,
      'aria-label': label,
      'aria-disabled': busy,
      onPointerDown(event) {
        drag.current = true;
        event.currentTarget.setPointerCapture(event.pointerId);
      },
      onChange(event) {
        if (drag.current) setPreview(event.currentTarget.valueAsNumber);
        else commit(event.currentTarget);
      },
      onPointerUp(event) {
        drag.current = false;
        commit(event.currentTarget);
      },
      onPointerCancel() {
        drag.current = false;
        setPreview(null);
      },
      onKeyDown(event) {
        if (event.key.startsWith('Arrow')) event.stopPropagation();
      },
    }),
    h(
      'i',
      { 'aria-hidden': true },
      choices.map((c) => h('b', { key: c.key }))
    )
  );
}
const slot = 'renderSlot(`conversation.input.model.options`,';
// Match the Chat column and its independent desktop/mobile open states.
adapt('dsh-client-ui-layout', 'client.js', [
  [
    "SIDEBAR_AUTO_COLLAPSE=1024",
    "SIDEBAR_AUTO_COLLAPSE=769"
  ],
  [
    "centeredSidebar?viewport/2:clampWidth(sidebar,264,420)",
    "centeredSidebar?viewport/2:260"
  ],
  [
    "const drawer=sidebarOccupied&&viewport<768&&!windowsTitlebar",
    "const drawer=sidebarOccupied&&(viewport<769||layoutInfo.sidebar===0)&&!windowsTitlebar"
  ],
  [
    "drawer?Math.min(layoutInfo.sidebar||280,Math.max(0,viewport-48))",
    "drawer?Math.min(viewport<769?Math.min(300,viewport*.82):260,Math.max(0,viewport-48))"
  ],
  [
    "sidebar:widths.sidebar,viewportWidth:window.innerWidth,narrowExpanded:false",
    "sidebar:localStorage.getItem(\"hlabs_sidebar_collapsed\")===\"1\"?0:260,viewportWidth:window.innerWidth,narrowExpanded:localStorage.getItem(\"hlabs_sidebar_collapsed_mobile\")===\"0\""
  ],
  [
    "if(d.layoutInfo.viewportWidth<1024)d.layoutInfo.narrowExpanded=!d.layoutInfo.narrowExpanded;else d.layoutInfo.sidebar=d.layoutInfo.sidebar===0?280:0",
    "if(d.layoutInfo.viewportWidth<769){d.layoutInfo.narrowExpanded=!d.layoutInfo.narrowExpanded;localStorage.setItem(\"hlabs_sidebar_collapsed_mobile\",d.layoutInfo.narrowExpanded?\"0\":\"1\")}else{d.layoutInfo.sidebar=d.layoutInfo.sidebar===0?260:0;localStorage.setItem(\"hlabs_sidebar_collapsed\",d.layoutInfo.sidebar?\"0\":\"1\")}"
  ],
  [
    "if(d.layoutInfo.viewportWidth<1024!==width<1024||d.layoutInfo.viewportWidth<768!==width<768)d.layoutInfo.narrowExpanded=false",
    "if(d.layoutInfo.viewportWidth<769!==width<769)d.layoutInfo.narrowExpanded=false"
  ]
]);
// Only the new conversation picker can create an ungrouped session. Pass the
// choice through normal navigation so draft transfer, errors and cancellation
// work exactly as they do when switching folders. The sentinel stays in the UI.
adapt('dsh-client-ui-workspace', 'client.js', [
  ['const ADD_WORKSPACE=', 'const NO_PROJECT="::hlabs-no-project";const ADD_WORKSPACE='],
  ['onPick,onClose,addOnly=false', 'onPick,onClose,allowStandalone=false,addOnly=false'],
  ['selectedId,onPick,onClose},renderDirectoryFlow', 'selectedId,onPick,onClose,allowStandalone},renderDirectoryFlow'],
  ['renderDirectoryFlow,selectedId,onPick,onClose', 'renderDirectoryFlow,allowStandalone,selectedId,onPick,onClose'],
  ['return surfaceFlow(props,owner=>renderSlot(`conversation.hero.workspace.directoryFlow`',
   'return surfaceFlow({...props,allowStandalone:true},owner=>renderSlot(`conversation.hero.workspace.directoryFlow`'],
  ['"group.ungrouped":`未分组`', '"picker.outside":`不在项目中工作`,"group.ungrouped":`未分组`'],
  ['"group.ungrouped":`Ungrouped`', '"picker.outside":`Work outside a project`,"group.ungrouped":`Ungrouped`'],
  ['"picker.search":`搜索工作区`', '"picker.search":`搜索项目`'],
  ['"menu.addWorkspace":`添加工作区…`', '"menu.addWorkspace":`添加项目…`'],
  ['const showSearch=!addOnly&&workspaces.length>1;', 'const showSearch=!addOnly&&(allowStandalone||workspaces.length>1);'],
  ['onSelect:handleSelect,onClose,side,portal:true', 'onSelect:handleSelect,onClose,side:allowStandalone?"top":side,listClassName:allowStandalone?"hl-project-menu":void 0,portal:true'],
  ['const pinAdd=!addOnly&&workspaces.length>0;',
   'if(allowStandalone)addEntries.push({id:NO_PROJECT,label:t("picker.outside"),icon:(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconCloseOutlineRegular,{size:16}),disabled:flowBusy});const pinAdd=!addOnly&&(allowStandalone||workspaces.length>0);'],
  ['selectedId,onSelect:handleSelect', 'selectedId:allowStandalone?(selectedId??NO_PROJECT):selectedId,onSelect:handleSelect'],
  ['if(workspace===void 0)throw new Error(`uiWorkspace.connectWorkspace',
   'if(workspaceId!==NO_PROJECT&&workspace===void 0)throw new Error(`uiWorkspace.connectWorkspace'],
  // Omitting both workspaceId and cwd uses the embedded host's neutral working
  // directory. Never adopt an old ungrouped session, which may retain a project cwd.
  ['const attempt=this.createInWorkspace(workspace,reuse).finally(',
   'const attempt=(workspaceId===NO_PROJECT?this.createNamed(reuse.agentPreset===void 0?{}:{agentPreset:reuse.agentPreset}):this.createInWorkspace(workspace,reuse)).finally('],
  ['const target=workspaceId??currentWorkspaceId??recent;',
   'const target=workspaceId??currentWorkspaceId??(current!==void 0&&workspace.phase==="ready"?NO_PROJECT:recent);'],
]);
adapt('dsh-client-ui-conversation', 'client.js', [
  // An attached session with a resolved cwd can accept input without a project label.
  ['const inert=sessionId===void 0||hero&&chipTitle===void 0;',
   'const inert=sessionId===void 0||hero&&chipTitle===void 0&&(!cwd||workspaces.phase!=="ready");'],
  ['"hero.chooseWorkspace":`选择工作区`', '"hero.chooseWorkspace":`选择项目`'],
  ['"hero.chooseWorkspace":`Choose workspace`', '"hero.chooseWorkspace":`Select project`'],
]);
// Drop only the preview announcement. Keep provider setup and permission dialogs.
adapt('dsh-client-ui-settings-models', 'client.js', [
  ['if(!nativeShell)ctx.slots.inject(`settings.onboarding`,()=>ctx.slots.register({name:`settings.onboarding`,id:`welcome-notice`,order:-100,inject:welcomeInjected},WelcomeNotice));', ''],
]);
adapt('dsh-client-ui-model-selection', 'client.js', [
  ['const chooseEffort=effort=>', 'const chooseEffort=(effort,stayOpen=false)=>'],
  [
    'submit({provider:state.current.provider,model:state.current.model,...effort===void 0?{}:{reasoningEffort:effort}})',
    'const next={provider:state.current.provider,model:state.current.model,...effort===void 0?{}:{reasoningEffort:effort}};if(stayOpen){lastActionRef.current="select";void select(next).then(ok=>{if(!ok)settleSelection(ok)})}else submit(next)',
  ],
  ['var ModelDirectory=class', HLabsEffort.toString() + ';var ModelDirectory=class'],
  [
    slot,
    'reasoning!==void 0&&react.createElement(HLabsEffort,{react,choices:effortChoices,current:effectiveEffort,busy,change:e=>chooseEffort(e,true),label:t("menu.effort")}),' +
      slot,
  ],
  [
    'currentChoice?.model.name??t(`trigger.fallback`)',
    'currentChoice?.model.name??state.current?.model??t(`trigger.fallback`)',
  ],
]);
adapt('dsh-client-ui-chat', 'index.js', [
  [
    '[FOLDED_REPLIES_FIELD]: z.union([...FOLDED_REPLIES]).default("all")',
    '[FOLDED_REPLIES_FIELD]: z.union([...FOLDED_REPLIES]).default("final")',
  ],
]);
adapt('dsh-client-ui-chat', 'client.js', [
  ['const DEFAULT_FOLDED_REPLIES=`all`', 'const DEFAULT_FOLDED_REPLIES=`final`'],
  ['section.foldedReplies??`all`', 'section.foldedReplies??`final`'],
]);
const write = (name, body) => {
  const dest = path.join(root, name);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, body);
};
const meta = {
  name: 'hlabs-harness-runtime',
  version: cli.version,
  private: true,
  type: 'module',
  dependencies: { '@deepseek-ai/dsh': cli.version },
};
write('package.json', JSON.stringify(meta, null, 2) + '\n');
write(
  'apps/cli/package.json',
  JSON.stringify({ name: cli.name, version: cli.version, type: 'module' }, null, 2) + '\n'
);
write(
  'PROVENANCE',
  'https://github.com/deepseek-ai/deepseek-harness\ndsh-v' +
    cli.version +
    '\na27af8b2726eccfcbdbffc1c79b5100248bb81bc\n'
);
fs.mkdirSync(path.join(root, 'node/bin'), { recursive: true });
fs.copyFileSync(process.argv[3], path.join(root, 'node/bin/node'));
fs.chmodSync(path.join(root, 'node/bin/node'), 0o755);
// Start a separate Node for DSH so that the host can keep its own native ABI.
// execve preserves the supervisor's PID, process group and shutdown handling.
write(
  'apps/cli/lib/bin.js',
  `import {fileURLToPath} from 'node:url';
const local = p => fileURLToPath(new URL('../../../'+p,import.meta.url));
const node = local('node/bin/node');
const cli = local('node_modules/@deepseek-ai/dsh/lib/bin.js');
process.execve(node,[node,cli,...process.argv.slice(2)],{...process.env,PATH:local('node/bin')+':'+process.env.PATH});
`
);
for (const [dir, pkg] of Object.entries({
  'apps/web': 'dsh-web-frontend',
  'packages/llm/token-meter': 'dsh-token-meter',
  'packages/session/session-stats': 'dsh-session-stats',
  'packages/schedule/schedule': 'dsh-schedule',
})) {
  const dest = path.join(root, dir);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (!fs.existsSync(dest))
    fs.symlinkSync(path.relative(path.dirname(dest), path.join(modules, pkg)), dest);
}

// Keep the installed web app and its Home Screen metadata on the HLabs mark.
const frontend = path.join(modules, 'dsh-web-frontend/dist');
const mark = path.resolve(import.meta.dirname, '../public/assets/logo.png');
const html = path.join(frontend, 'index.html');
fs.writeFileSync(html, fs.readFileSync(html, 'utf8')
  .replace('<title>DeepSeek Harness</title>', '<title>HLabs Code</title>')
  .replace('name="apple-mobile-web-app-title" content="DSH"', 'name="apple-mobile-web-app-title" content="HLabs Code"'));
const manifest = path.join(frontend, 'manifest.webmanifest');
const app = JSON.parse(fs.readFileSync(manifest, 'utf8'));
app.name = 'HLabs Code';
app.short_name = 'HLabs';
fs.writeFileSync(manifest, JSON.stringify(app, null, 2));
for (const item of [...app.icons, {src:'apple-touch-icon.png', sizes:'180x180'}]) {
  const size = item.sizes.split('x')[0];
  require('node:child_process').execFileSync('sips',['-z',size,size,mark,'--out',path.join(frontend,item.src)]);
}

installSharedModels(root);
