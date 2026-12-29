import fs from 'node:fs';
import path from 'node:path';

export function installSharedModels(root) {
  const modules = path.join(root, 'node_modules/@deepseek-ai');
  fs.copyFileSync(
    new URL('./shared-models.mjs', import.meta.url),
    path.join(modules, 'hlabs-shared-models.mjs')
  );
  function patch(pkg, entry, changes) {
    const file = path.join(modules, pkg, 'lib', entry);
    let source = fs.readFileSync(file, 'utf8');
    const v1 = '// HLabs shared models v1\n';
    const tag = pkg === 'dsh-agent-default-model' ? '// HLabs shared models v2\n' : v1;
    if (source.startsWith(tag)) return;
    if (source.startsWith(v1)) {
      const previous =
        'if(shared && (shared.provider!==this.config.provider.get() || shared.model!==this.config.model.get())) return {...shared};';
      if (!source.includes(previous)) throw Error('Unexpected shared model selection in ' + pkg);
      fs.writeFileSync(
        file,
        tag + source.slice(v1.length).replace(previous, 'if(shared) return {...shared};')
      );
      return;
    }
    for (const [needle, replacement] of changes) {
      if (source.split(needle).length !== 2) throw Error('Unexpected ' + pkg + ': ' + needle);
      source = source.replace(needle, () => replacement);
    }
    fs.writeFileSync(file, tag + source);
  }
  const shared = 'import * as hlabs from "../../hlabs-shared-models.mjs";\n';
  patch('dsh-llm-pi-ai', 'index.js', [
    ['function apply(ctx, config) {', shared + 'function apply(ctx, config) {\n let lastShared;'],
    [
      'if (raw === lastRaw && memoized !== void 0) return memoized;',
      'const shared=hlabs.sharedCatalog(); if (raw === lastRaw && shared===lastShared && memoized !== void 0) return memoized;',
    ],
    [
      'const next = resolveProfiles(structuredClone(raw), "deferred");',
      'const next = hlabs.bindProfiles(resolveProfiles({...structuredClone(raw),...structuredClone(shared?.providers)}, "deferred"),shared); lastShared=shared;',
    ],
    [
      'const ref = profile.apiKeyEnv;',
      'if(hlabs.isShared(profile)) return hlabs.sharedKey(profile); const ref = profile.apiKeyEnv;',
    ],
    [
      'const storedDiscoveryProfile = (provider) => {',
      'const storedDiscoveryProfile = (provider) => { if(provider?.startsWith("hlabs-chat-")) return;',
    ],
    [
      'ensureRegistrationFacts();\n\tctx.on("loader/volatile-update"',
      'ensureRegistrationFacts();\n ctx.effect(()=>hlabs.onCatalogChange(()=>{try{ensureRegistrationFacts();ensureDirectory()}catch{ctx.logger.warn("HLabs model update unavailable")}}));\n ctx.on("loader/volatile-update"',
    ],
  ]);
  patch('dsh-agent-default-model', 'index.js', [
    ['function selection(settings) {', shared + 'function selection(settings) {'],
    [
      'currentSelection() {',
      'currentSelection() {\n const shared=hlabs.sharedCatalog()?.selected; if(shared) return {...shared};',
    ],
  ]);
  patch('dsh-client-ui-model-selection', 'client.js', [
    [
      'const result=await this.selectModel(selection);',
      'const result=await this.selectModel(selection);if(result.ok&&selection.provider.startsWith("hlabs-chat-"))window.dispatchEvent(new CustomEvent("hlabs-model-selected",{detail:selection}));',
    ],
    [
      'groups:catalog.value.groups,failures:catalog.value.failures',
      'groups:catalog.value.groups.some(group=>group.id.startsWith("hlabs-chat-"))?catalog.value.groups.filter(group=>group.id.startsWith("hlabs-chat-")):catalog.value.groups,failures:catalog.value.failures',
    ],
  ]);
}
