import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fixture, removeTemp } from './fixtures.mjs';

export function systemBrowser() {
  const windows = [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean);
  const candidates = process.platform === 'win32'
    ? ['Google/Chrome/Application/chrome.exe', 'Microsoft/Edge/Application/msedge.exe'].flatMap(name => windows.map(dir => join(dir, name)))
    : ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/microsoft-edge', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  return candidates.find(path => existsSync(path));
}


// Report over HTTP so enterprise policies can disable remote debugging. A fresh user-data-dir
// prevents the process from reusing an interactive browser or touching its tabs.
export async function browserReport(exe, url, report) {
  const f = fixture(), profile = join(f.root, 'browser-profile');
  const windows = process.platform === 'win32';
  let child, closed, deadline;
  try {
    mkdirSync(profile);
    child = spawn(exe, ['--headless=new', '--user-data-dir=' + profile, '--window-size=1000,950',
      '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-extensions',
      '--disable-sync', '--disable-component-update', '--disable-breakpad', '--disable-crash-reporter',
      '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-search-engine-choice-screen',
      ...(process.getuid?.() === 0 ? ['--no-sandbox'] : []), url],
    { cwd: f.root, env: f.env, windowsHide: true, detached: !windows, stdio: 'ignore' });
    closed = once(child, 'close');
    return await Promise.race([report, closed.then(([code]) => { throw new Error('Browser exited before POST /report (' + code + ')'); }),
      new Promise((_, reject) => { deadline = setTimeout(() => reject(new Error('Browser report timed out')), 24000); })]);
  } finally {
    clearTimeout(deadline);
    try {
      if (child?.pid && child.exitCode === null && !child.signalCode) {
        if (windows) {
          await promisify(execFile)('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 })
            .catch(err => { if (child.exitCode === null && !child.signalCode) throw err; });
        } else {
          try { process.kill(-child.pid, 'SIGKILL'); } catch (err) { if (err.code !== 'ESRCH') throw err; }
        }
      }
      if (closed) await closed;
    } finally { removeTemp(f.root); }
  }
}

