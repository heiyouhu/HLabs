const fs = require('node:fs'),
  path = require('node:path'),
  { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '../../../native');
const dest = path.resolve(__dirname, '../../.assistant');
const bundle = path.join(dest, 'Jarvis.app');
const exe = path.join(bundle, 'Contents/MacOS/Jarvis');
const run = (cmd, args) => execFileSync(cmd, args, { cwd: root, stdio: 'inherit' });
run('./scripts/swiftpm.sh', ['build', '-c', 'release', '--product', 'Vela']);
fs.rmSync(dest, { recursive: true, force: true });
fs.mkdirSync(path.dirname(exe), { recursive: true });
fs.copyFileSync(path.join(root, '.build/release/Vela'), exe);
const plist = path.join(bundle, 'Contents/Info.plist');
fs.copyFileSync(path.join(root, 'Support/Info.plist'), plist);
for (const [key, val] of Object.entries({
  CFBundleIdentifier: 'com.hlabs.desktop.assistant',
  CFBundleDisplayName: 'Jarvis',
  CFBundleShortVersionString: require('../../package.json').version,
  CFBundleVersion: require('../../package.json').version,
  CFBundleName: 'Jarvis',
  CFBundleExecutable: 'Jarvis',
  NSMicrophoneUsageDescription: 'Jarvis 在本机识别语音指令。可在菜单栏暂停聆听。',
  NSScreenCaptureUsageDescription: 'Jarvis 在本机分析圈选内容和屏幕。',
}))
  run('plutil', ['-replace', key, '-string', val, plist]);
fs.writeFileSync(plist, fs.readFileSync(plist, 'utf8').replaceAll('Vela', 'Jarvis'));
run('plutil', ['-remove', 'CFBundleURLTypes', plist]);
run('codesign', ['--force', '--sign', '-', bundle]);
for (const sub of ['Config', 'service']) {
  fs.mkdirSync(path.join(dest, sub));
  for (const file of fs.readdirSync(path.join(root, sub)))
    if (file === 'default.json' || file.endsWith('.py'))
      fs.copyFileSync(path.join(root, sub, file), path.join(dest, sub, file));
}
const models = path.dirname(fs.realpathSync(path.join(root, 'Models/qwen3-asr-0.6b-8bit')));
const python = process.env.VELA_PYTHON || path.resolve(models, '../.venv/bin/python');
const llama = process.env.VELA_LLAMA_SERVER || '/opt/homebrew/bin/llama-server';
for (const file of [python, llama]) fs.accessSync(file, fs.constants.X_OK);
fs.writeFileSync(path.join(dest, 'runtime.json'), JSON.stringify({ models, python, llama }));
