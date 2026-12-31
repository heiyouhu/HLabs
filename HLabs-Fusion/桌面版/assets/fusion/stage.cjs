const fs = require('node:fs'),
  path = require('node:path');
function stage(root) {
  const official =
    fs.existsSync(path.join(root, 'node_modules/@deepseek-ai/dsh-agent-loop/lib/index.js')) &&
    !fs.existsSync(path.join(root, 'packages/core/agent-loop/lib/index.js'));
  if (official && fs.existsSync(path.join(root,'node_modules/@deepseek-ai/dsh-tool-agent-team'))) {
    require('./team-stage.cjs')(root);
  }
  // The packaged runtime may already have the model picker from an earlier
  // adaptation. Refresh that one component without reapplying the other edits.
  const picker = path.join(root, 'node_modules/@deepseek-ai/dsh-client-ui-model-selection/lib/client.js');
  if (official && fs.existsSync(picker)) {
    const original = fs.readFileSync(picker, 'utf8');
    if (original.includes('function HLabsEffort(')) {
      const component = /function HLabsEffort\([\s\S]*?(?=;var ModelDirectory=class)/;
      if (!component.test(original)) throw Error('Harness 推理等级接口已变化');
      const next = original.replace(component, () => require('./effort.cjs').toString());
      if (next !== original) fs.writeFileSync(picker, next);
    }
  }
  const loop = official ? 'node_modules/@deepseek-ai/dsh-agent-loop' : 'packages/core/agent-loop';
  const controller = official
    ? 'node_modules/@deepseek-ai/dsh-api-session-controller'
    : 'packages/api/session-controller';
  function patch(part, changes) {
    const file = path.join(root, part, 'lib/index.js');
    let s = fs.readFileSync(file, 'utf8');
    if (!s.includes('// HLabs Fusion v1')) {
      for (const [a, b] of changes) {
        if (s.split(a).length !== 2) throw Error('Harness 接口已变化，请核对 ' + part);
        s = s.replace(a, b);
      }
      fs.writeFileSync(file, '// HLabs Fusion v1\n' + s);
    }
  }
  for (const name of ['privacy.cjs', 'guard.cjs'])
    fs.copyFileSync(path.join(__dirname, name), path.join(root, loop, 'lib', name));
  patch(
    loop,
    official
      ? [
          [
            'const result = await this.loopCtx.tools.execute({',
            'await fusionPolicy.check(this.loopCtx, this, toolCalls, signal);\n const result = await this.loopCtx.tools.execute({',
          ],
          [
            'messages: boundaryMessages,',
            'messages: fusionPolicy.prepare(this.session, boundaryMessages),',
          ],
          [
            'import { Service } from "@deepseek-ai/cordis";',
            'import fusionPolicy from "./guard.cjs";\nimport { Service } from "@deepseek-ai/cordis";',
          ],
        ]
      : [
          [
            'async function executeToolCalls(ctx,',
            'import fusionPolicy from "./guard.cjs";\nasync function executeToolCalls(ctx,',
          ],
          [
            'const planned = toolCalls.map',
            'await fusionPolicy.check(ctx, agent, toolCalls, signal);\n const planned = toolCalls.map',
          ],
          [
            'messages: boundaryMessages,',
            'messages: fusionPolicy.prepare(this.session,boundaryMessages),',
          ],
        ]
  );
  patch(controller, [
    [
      'agent.cancel({ kind: "user" }, { keepInbox: true });',
      `
    const fusion = agent.id.startsWith("fusion-");
    agent.cancel({ kind: "user" }, { keepInbox: !fusion });
    if (fusion) {
      const jobs=this.ctx.get("jobs");
      for (const job of jobs?.list(agent) ?? []) if(job.status==="running") jobs.kill(job.id,agent,"user");
    }`,
    ],
  ]);
}
module.exports = stage;
if (require.main === module) stage(process.argv[2]);
