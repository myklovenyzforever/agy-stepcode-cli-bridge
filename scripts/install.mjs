#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, unlinkSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { PLUGIN_ROOT, resolveGeminiBaseDir } from '../lib/paths.mjs';
import { resolveStepCodeLaunchSpec } from '../lib/stepcode-client.mjs';

const pluginName = 'agy-stepcode-bridge';
const plugins = resolve(resolveGeminiBaseDir(), 'config', 'plugins');
const target = join(plugins, pluginName);
const required = [
  '.gitignore', 'LICENSE', 'CHANGELOG.md', 'README.md', 'package.json', 'plugin.json', 'mcp_config.json', 'assets/logo.svg',
  'bridge-daemon.mjs', 'lib/paths.mjs', 'lib/store.mjs', 'lib/stepcode-client.mjs', 'lib/stepcode-config.mjs',
  'lib/stepcode-quota.mjs', 'lib/job-runner.mjs', 'lib/hub-service.mjs', 'lib/http-bridge.mjs', 'lib/file-tools.mjs',
  'lib/cdp-injector.mjs', 'lib/cdp-socket.mjs', 'mcp/hub-client.mjs', 'mcp/server.mjs', 'sidecars/panel/sidecar.json',
  'sidecars/panel/main.mjs', 'sidecars/panel/routes.mjs',
  'sidecars/panel/overlay-client.js', 'sidecars/panel/web/index.html', 'sidecars/panel/web/app.js', 'sidecars/panel/web/styles.css',
  'sidecars/panel/web/modules/state-sync.js', 'sidecars/panel/web/modules/markdown-diff.js',
  'sidecars/panel/web/modules/job-inspector.js', 'sidecars/panel/web/modules/accounts-settings.js',
  'sidecars/panel/web/modules/history-threads.js',
  'rules/AGENTS.md', 'skills/stepcode-bridge/SKILL.md', 'scripts/install.mjs', 'tests/bridge.test.mjs', 'tests/mock-step.mjs',
  'tests/security-scope.test.mjs', 'tests/protocol-runner.test.mjs', 'tests/store-persistence.test.mjs',
  'tests/cdp-capsule.test.mjs', 'tests/ui-behavior.test.mjs', 'tests/helpers/fixtures.mjs', 'tests/helpers/panel.mjs',
  'tests/helpers/capsule-dom.mjs', 'tests/helpers/debugger.mjs', 'tests/helpers/browser.mjs', 'tests/helpers/browser-checks.js',
];

function* scripts(dir) {
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    if (item.name === '.git' || item.name === 'node_modules') continue;
    const path = join(dir, item.name);
    if (item.isDirectory()) yield* scripts(path);
    else if (item.isFile() && /\.(mjs|js)$/.test(item.name)) yield path;
  }
}

function doctor(dir) {
  if (Number(process.versions.node.split('.')[0]) < 20) throw new Error('需要 Node.js 20 或更高版本。');
  console.log(`[doctor] Node.js ${process.versions.node}`);
  for (const file of required) if (!existsSync(join(dir, file))) throw new Error(`缺少 ${file}`);
  for (const file of required.filter((name) => name.endsWith('.json'))) JSON.parse(readFileSync(join(dir, file), 'utf8'));
  let count = 0;
  for (const file of scripts(dir)) {
    const result = spawnSync(process.execPath, ['--check', file], { windowsHide: true, stdio: 'ignore' });
    if (result.status !== 0) throw new Error(`语法检查失败 ${relative(dir, file)}`);
    count++;
  }
  const spec = resolveStepCodeLaunchSpec();
  console.log(`[doctor] ${required.length} 个必需文件齐备，${count} 个 JS 文件通过语法检查`);
  console.log(`[doctor] StepCode ${spec.command === process.execPath ? '脚本' : '可执行文件'}已找到`);
}

function assertOwnedTarget() {
  if (!existsSync(target)) return;
  if (relative(realpathSync(plugins), realpathSync(target)) !== pluginName) throw new Error('安装目标指向其他目录。');
  const manifest = join(target, 'plugin.json');
  if (readdirSync(target).length && (!existsSync(manifest) || JSON.parse(readFileSync(manifest, 'utf8')).name !== pluginName)) {
    throw new Error('安装目录已由其他项目使用。');
  }
}

function targetFile(relativePath) {
  const dest = join(target, relativePath);
  let current = target;
  for (const part of relative(target, dest).split(sep)) {
    current = join(current, part);
    if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('安装目标包含符号链接。');
  }
  return dest;
}

const action = process.argv[2] || 'install';
try {
  if (action === 'doctor') doctor(PLUGIN_ROOT);
  else if (action === 'install') {
    doctor(PLUGIN_ROOT);
    assertOwnedTarget();
    if (!existsSync(target) || realpathSync(PLUGIN_ROOT) !== realpathSync(target)) {
      mkdirSync(target, { recursive: true });
      for (const file of required) {
        const dest = targetFile(file);
        mkdirSync(dirname(dest), { recursive: true });
        copyFileSync(join(PLUGIN_ROOT, file), dest);
      }
      doctor(target);
    }
    console.log('[install] 插件已就位，请在 Antigravity 中重新加载插件。');
  } else if (action === 'uninstall') {
    assertOwnedTarget();
    if (existsSync(target)) {
      const files = required.map(targetFile);
      for (const file of files) if (existsSync(file)) unlinkSync(file);
      const dirs = new Set([target]);
      for (const file of files) {
        for (let dir = dirname(file); dir !== target; dir = dirname(dir)) dirs.add(dir);
      }
      for (const dir of [...dirs].sort((a,b) => b.length - a.length)) {
        if (existsSync(dir) && !readdirSync(dir).length) rmdirSync(dir);
      }
    }
    console.log('[uninstall] 已移除插件发行文件，StepCode 配置和对话数据保留。');
  } else throw new Error('用法：node scripts/install.mjs install | doctor | uninstall');
} catch (err) {
  console.error(`[${action}] ${err.message}`);
  process.exitCode = 1;
}
