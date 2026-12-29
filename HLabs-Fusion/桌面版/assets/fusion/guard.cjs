'use strict';
const fs = require('node:fs'),
  path = require('node:path');
const { sanitize, clean } = require('./privacy.cjs');
function permit(session) {
  if (!/^fusion-[a-f0-9-]{36}$/.test(session.id)) throw Error('任务标识无效');
  const grant = JSON.parse(
    fs.readFileSync(path.join(process.env.DSH_HOME, 'fusion-grants', session.id + '.json'), 'utf8')
  );
  const root = fs.realpathSync(session.header.cwd);
  const info = fs.statSync(root);
  if (root !== grant.root || info.ino !== grant.ino || info.dev !== grant.dev)
    throw Error('项目授权失效');
  return root;
}
function prepare(session, messages) {
  if (!session.id.startsWith('fusion-')) return messages;
  permit(session);
  return sanitize(messages);
}
async function check(ctx, agent, blocks, signal) {
  if (!agent.id.startsWith('fusion-')) return;
  const root = permit(agent.session);
  for (const b of blocks) {
    const args = typeof b.arguments === 'string' ? JSON.parse(b.arguments) : b.arguments;
    if (
      ![
        'read',
        'edit',
        'write',
        'bash',
        'glob',
        'grep',
        'ls',
        'list',
        'read_file',
        'write_file',
        'update_plan',
        'todo_write',
      ].includes(b.name)
    )
      throw Error('融合任务未启用此工具，请在 Code 中手动操作');
    for (const field of ['path', 'file_path', 'filePath', 'directory', 'cwd', 'workdir']) {
      if (!args[field]) continue;
      const file = path.resolve(root, args[field]);
      let parent = file;
      while (!fs.existsSync(parent) && path.dirname(parent) !== parent) {
        if (fs.lstatSync(parent, { throwIfNoEntry: false })?.isSymbolicLink())
          throw Error('目标链接不可用');
        parent = path.dirname(parent);
      }
      const resolved = fs.realpathSync(parent);
      if (
        (file !== root && !file.startsWith(root + '/')) ||
        (resolved !== root && !resolved.startsWith(root + '/')) ||
        [file, resolved].some((name) =>
          /(^|\/)(\.env(?:\.|$)|\.ssh|\.git(?:\/|$)|\.npmrc|\.credentials|.*\.(pem|key)$)/i.test(
            name
          )
        )
      )
        throw Error('项目外路径或敏感文件');
    }
    let reason = '';
    if (b.name === 'bash') {
      const cmd = String(args.command || args.cmd || '');
      if (args.run_in_background || args.background) throw Error('请在 Code 中管理独立作业');
      if (
        !/^(?:npm (?:test|run (?:check|test|verify))|swift test|python3 -m unittest|git status|git diff)$/.test(
          cmd.trim()
        )
      )
        reason = cmd || JSON.stringify(args);
    } else if (
      args.sandbox_permissions === 'require_escalated' ||
      (b.name === 'edit' && (!String(args.new_string || '').trim() || args.replace_all)) ||
      (/write/.test(b.name) && !String(args.content || '').trim())
    )
      reason = JSON.stringify(args);
    if (args.sandbox_permissions === 'require_escalated')
      reason = '请求扩大权限 · ' + JSON.stringify(args);
    if (reason) {
      const result = await ctx.get('approval')?.request({
        agent,
        toolName: b.name,
        callId: b.id,
        signal,
        reason: clean(reason).slice(0, 2400),
      });
      if (result !== 'allowed-once') throw Error('未获用户确认');
    }
    permit(agent.session);
  }
}
module.exports = { check, prepare };
