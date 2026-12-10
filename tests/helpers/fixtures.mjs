import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join, relative } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { PLUGIN_ROOT } from '../../lib/paths.mjs';
import { StepCodeBridgeHub } from '../../lib/hub-service.mjs';

const testsDir = realpathSync(join(PLUGIN_ROOT, 'tests'));
// Fixture worktrees are nested inside the checkout. Git must never ascend into the plugin itself.
process.env.GIT_CEILING_DIRECTORIES = PLUGIN_ROOT;
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CONFIG_GLOBAL = join(testsDir, 'empty-fixture.gitconfig');

export const json = file => JSON.parse(readFileSync(file, 'utf8'));
export const write = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2));
export const temp = () => mkdtempSync(join(testsDir, '.bridge-test-'));

export function removeTemp(dir) {
  const target = realpathSync(dir);
  assert.equal(dirname(target), testsDir);
  assert.match(relative(testsDir, target), /^\.bridge-test-[\w-]+$/);
  rmSync(target, { recursive: true, force: true, maxRetries: 12, retryDelay: 80 });
}

export async function until(fn, description = 'fixture event', timeout = 5000) {
  const deadline = Date.now() + timeout;
  do {
    const result = await fn();
    if (result) return result;
    await delay(16);
  } while (Date.now() < deadline);
  throw new Error('Timed out waiting for ' + description);
}

export function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=Bridge fixture', '-c', 'user.email=fixture@invalid',
    '-c', 'commit.gpgSign=false', '-c', 'core.autocrlf=false', ...args],
  { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

export function fixture() {
  const root = temp(), home = join(root, 'home'), work = join(root, '项目 & workspace'), data = join(root, 'data');
  for (const dir of [home, work, data]) mkdirSync(dir);
  // Only inherit OS launch essentials. All credentials, logs, profiles and temporary files belong to this fixture.
  const env = {};
  for (const name of ['PATH', 'SystemRoot', 'ComSpec', 'PATHEXT', 'WINDIR', 'SystemDrive',
    'GIT_CEILING_DIRECTORIES', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL']) {
    if (process.env[name]) env[name] = process.env[name];
  }
  Object.assign(env, { HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, TEMP: root, TMP: root, TMPDIR: root,
    STEPCODE_HOME: home, STEPCODE_BIN: join(testsDir, 'mock-step.mjs'), STEP_TEST_HOME: home,
    ANTIGRAVITY_GEMINI_DIR: home, AGY_STEPCODE_DATA_DIR: data, AGY_STEPCODE_DISABLE_CDP: '1' });
  writeFileSync(join(home, 'ready'), '');
  writeFileSync(join(home, 'config.toml'), 'defaultProvider = "stepfun"\ndefaultModel = "step-5"\ndefaultThinkingLevel = "max"\n');
  write(join(home, 'models.json'), { providers: {
    stepfun: { models: [{ id: 'step-5', thinkingLevelMap: { off: 'off', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' } }, { id: 'small', reasoning: false }] },
    step: { baseUrl: 'http://127.0.0.1/v1', models: [{ id: 'step-3.5-flash-2603', thinkingLevelMap: { low: 'low', medium: 'medium', high: 'high' } }] },
  } });
  return { root, home, work, data, env };
}

export function createHub(t, options = {}, setup) {
  const f = fixture();
  let hub;
  t.after(async () => { try { await hub?.shutdown(); } finally { removeTemp(f.root); } });
  setup?.(f);
  hub = new StepCodeBridgeHub({ dataDir: f.data, env: f.env, ...options });
  return { ...f, hub };
}

export async function listen(handler) {
  const server = createServer(handler);
  await new Promise((done, fail) => server.once('error', fail).listen(0, '127.0.0.1', done));
  return { server, url: 'http://127.0.0.1:' + server.address().port, close: () => new Promise(done => {
    server.close(done);
    server.closeAllConnections();
  }) };
}
