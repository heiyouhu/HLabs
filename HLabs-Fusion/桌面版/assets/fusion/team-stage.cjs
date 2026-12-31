const fs = require('node:fs');
const path = require('node:path');
const { teamGuidance, teamContext, createDispatch } = require('./team-coordinator.cjs');
const teamDock = require('./team-dock.cjs');

// Fail on unexpected upstream shape. Version the patch by its exact content
// so a repeated stage can refresh existing 3.1 builds without stacking hooks.
function stageTeams(root) {
  const modules = path.join(root, 'node_modules/@deepseek-ai');
  const updates = [];
  function adapt(pkg, entry, changes) {
    const file = path.join(modules, 'dsh-' + pkg, 'lib', entry);
    const original = fs.readFileSync(file, 'utf8');
    // Remove the previous injected definitions, retaining their upstream
    // anchors. These packages can be staged more than once during packaging.
    let source = original
      .replace('可在输入框上方查看分工。', '可在右侧「智能体团队」查看分工。')
      .replace(/\/\* HLabs team tab \*\/[\s\S]*?\/\* end HLabs team tab \*\//, '')
      .replace(/function teamGuidance\(isLead\) \{[\s\S]*?\n(?=const TEAM_POLICY =)/, '')
      .replace(
        /function createDispatch\(\) \{[\s\S]*?\nconst hlabsDispatch = createDispatch\(\);\n/,
        ''
      )
      .replace(
        /(function registerAgentTeamUi\(ctx\)\{)\n    const HLabsDock = [\s\S]*?\n    \},HLabsDock\)\);\n  /,
        '$1'
      );
    for (const [from, to] of changes) {
      if (source.includes(to)) continue;
      if (source.split(from).length !== 2)
        throw Error('Harness Team 接口不匹配 · ' + pkg + ' · ' + from.slice(0, 48));
      source = source.replace(from, () => to);
    }
    if (original !== source) updates.push([file, source]);
  }
  adapt('tool-agent-team', 'index.js', [
    ['const TEAM_POLICY =', [teamGuidance, teamContext, 'const TEAM_POLICY ='].join('\n')],
    [
      'ctx.systemPrompt.section({',
      `ctx.systemPrompt.context({
      name: "hlabs:team-board", order: ctx.systemPrompt.getContextOrder("SUBAGENT_DELEGATION"),
      required: true, interpolate: false, text: ({agent}) => teamContext(ctx,enabled,agent)
    });
    ctx.systemPrompt.section({`,
    ],
    [
      'enabled(agent) ? TEAM_POLICY : ""',
      'enabled(agent) ? TEAM_POLICY + teamGuidance(ctx.subagents.rootOf(agent) === agent) : ""',
    ],
  ]);
  adapt('tool-subagent', 'index.js', [
    [
      'const name = "tool-subagent";',
      createDispatch.toString() +
        '\nconst hlabsDispatch = createDispatch();\nconst name = "tool-subagent";',
    ],
    [
      'name: (await ctx.subagents.startActivation({',
      'name: (await hlabsDispatch(ctx,parent,args,exec.signal,(text)=>ctx.subagents.startActivation({',
    ],
    [
      'delivery: "parent"\n\t\t\t\t\t})).name',
      'delivery: "parent", prompt: [{type:"text",text}]\n\t\t\t\t\t}),message=>new ToolArgsError([message]))).name',
    ],
  ]);
  // Seed a smaller first opening. Never replace an existing user drag width.
  adapt('client-ui-layout', 'client.js', [
    [
      'setRightbar:(d,px)=>{',
      'initialTeamWidth:d=>{d.layoutInfo.rightbar??=352},setRightbar:(d,px)=>{',
    ],
  ]);
  // NotAllowedError can also come from the browser or the embedding shell.
  if (fs.existsSync(path.join(modules, 'dsh-experimental-client-ui-voice-input/lib/client.js'))) {
    adapt('experimental-client-ui-voice-input', 'client.js', [
      [
        '麦克风权限未开启，请在浏览器和系统设置中允许访问。',
        '麦克风访问被拒绝。请检查系统或浏览器的麦克风权限，已允许时请重新打开应用。',
      ],
    ]);
  }
  const hook = 'function registerAgentTeamUi(ctx){';
  const dock = `/* HLabs team tab */(${teamDock})(ctx,react,_deepseek_ai_dsh_client_ui_primitives_client.IconAgentsOutlineRegular,NS);/* end HLabs team tab */`;
  adapt('client-ui-agent-team', 'client.js', [
    [hook, hook + dock],
    // Mount the native switch in the options list. Its session guards, pending
    // state and confirmation when disabling an active team stay with the row.
    [
      'id:`agent-team`,locale:NS},TeamModeToggle));yield scope.slots.inject(`conversation.input.model.pane`,()=>scope.slots.register({name:`conversation.input.model.pane`,key:`agent-team`,locale:NS,inject:sessionId=>({selectTeamMode:',
      'id:`agent-team`,locale:NS,inject:sessionId=>({selectTeamMode:',
    ],
    [
      'className:TeamModeToggle_module_css_default.label,children:t(`mode.label`)',
      'className:TeamModeToggle_module_css_default.label,title:t(`mode.description`),children:t(`command.title`)',
    ],
    [
      'label:t(`mode.label`),onChange:select,autoFocus:true,describedBy:descriptionId',
      'label:t(`command.title`),onChange:select,autoFocus:false,describedBy:descriptionId',
    ],
    [
      'id:descriptionId,className:TeamModeToggle_module_css_default.description',
      'id:descriptionId,hidden:true,className:TeamModeToggle_module_css_default.description',
    ],
    [
      '通过共享任务板协调多个智能体的分工与进度，复杂任务表现更佳，token 开销也相应更高。',
      'Leo 会先拆解目标，再按任务创建专家。独立任务并行，依赖任务接力完成。可在右侧「智能体团队」查看分工。多人协作会额外消耗 Token。',
    ],
    [
      'text:task.subject,time:null',
      'text:(task.ownerName ? task.ownerName+" · " : "")+task.subject,time:null',
    ],
  ]);
  for (const [file, source] of updates) fs.writeFileSync(file, source);
}
module.exports = stageTeams;
if (require.main === module) stageTeams(process.argv[2]);
