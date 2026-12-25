// test/desktop-restart.test.mjs
// Windows 桌面版（Electron）「立即重启 DSH 服务」回归用例。
//
// 背景：DSH Desktop 的 Host 是 Electron 主进程的子进程，旧实现遇到桌面版直接拒绝，
// 升级后点「立即重启」永远不生效，升级提示循环出现。Windows 桌面版改由独立的
// desktop-restart-helper 结束 Electron 主进程与旧 Host，再用同一可执行文件重启应用。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BridgeService } from '../lib/index.js';

const HELPER = join(dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'desktop-restart-helper.mjs');
const quietLogger = { info() {}, warn() {}, error() {}, debug() {} };
const DESKTOP_VERSIONS = { node: '24.22.3', electron: '44.11.5' };
const DESKTOP_ARGV1 = 'C:/DSH/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js';
const EXE = 'C:\\Program Files\\DeepSeek Harness\\DeepSeek Harness.exe';

const makeService = () => new BridgeService({ dshPort: 3080, proxyPort: 3082, logger: quietLogger });

/** 造一个会异步发出 spawn 的 mock 子进程，记录调用参数。 */
function makeFakeSpawn(calls, { emit = 'spawn' } = {}) {
  return (cmd, args, options) => {
    calls.push({ cmd, args, options });
    const child = new EventEmitter();
    child.pid = 4242;
    child.unref = () => {};
    queueMicrotask(() => {
      if (emit === 'error') child.emit('error', new Error('spawn helper EACCES'));
      else child.emit('spawn');
    });
    return child;
  };
}

const windowsDesktopOptions = (dir, extra = {}) => ({
  processVersions: DESKTOP_VERSIONS,
  argv1: DESKTOP_ARGV1,
  platform: 'win32',
  mainPid: 12345,
  hostPid: 12346,
  exePath: EXE,
  env: { DSH_HOME: dir },
  scheduleExit: () => {},
  ...extra,
});

test('Windows 桌面版：restartDsh 派生桌面重启助手并返回成功', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-desktop-restart-unit-'));
  try {
    const calls = [];
    const result = await makeService().restartDsh(
      windowsDesktopOptions(dir, { spawnImpl: makeFakeSpawn(calls) }),
    );
    assert.equal(result.ok, true, `应返回成功：${result.error}`);
    assert.match(result.message, /桌面版/);
    assert.equal(calls.length, 1, '应恰好派生一个助手');
    assert.equal(calls[0].cmd, process.execPath);
    assert.equal(calls[0].args[0], HELPER);
    assert.equal(calls[0].options.detached, true);
    assert.equal(calls[0].options.stdio, 'ignore');
    assert.equal(calls[0].options.env.ELECTRON_RUN_AS_NODE, '1', '助手必须以 Node 模式运行');
    const payload = JSON.parse(calls[0].args[1]);
    assert.equal(payload.mainPid, 12345);
    assert.equal(payload.hostPid, 12346);
    assert.equal(payload.exePath, EXE);
    const log = readFileSync(join(dir, 'dsh-bridge', 'restart.log'), 'utf8');
    assert.match(log, /桌面版重启请求/);
    assert.match(log, /已派生桌面版重启助手/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Windows 桌面版：无法定位主进程时拒绝，不派生助手', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-desktop-restart-unit-'));
  try {
    const calls = [];
    const result = await makeService().restartDsh(
      windowsDesktopOptions(dir, { mainPid: 12346, spawnImpl: makeFakeSpawn(calls) }),
    );
    assert.equal(result.ok, false);
    assert.equal(result.desktopManaged, true);
    assert.match(result.error, /无法定位/);
    assert.equal(calls.length, 0, '非法 pid 绝不能派生助手');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Windows 桌面版：助手派生失败 → ok:false 且说明 DSH 仍在运行', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-desktop-restart-unit-'));
  try {
    const calls = [];
    const result = await makeService().restartDsh(
      windowsDesktopOptions(dir, { spawnImpl: makeFakeSpawn(calls, { emit: 'error' }) }),
    );
    assert.equal(result.ok, false);
    assert.match(result.error, /EACCES/);
    assert.match(result.error, /仍在运行/);
    const log = readFileSync(join(dir, 'dsh-bridge', 'restart.log'), 'utf8');
    assert.match(log, /派生桌面版重启助手失败/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('桌面版重启助手（Windows）：结束旧主进程与 Host 后再启动新实例，且不继承 ELECTRON_RUN_AS_NODE', {
  skip: process.platform === 'win32' ? false : '仅 Windows 会走桌面版重启助手',
}, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-desktop-restart-e2e-'));
  const logFile = join(dir, 'restart.log');
  const markerFile = join(dir, 'marker.json');
  const markerScript = join(dir, 'marker-app.cjs');
  writeFileSync(
    markerScript,
    'const fs=require("node:fs");'
      + 'fs.writeFileSync(process.argv[2],JSON.stringify({pid:process.pid,electronRunAsNode:process.env.ELECTRON_RUN_AS_NODE??null}));'
      + 'setInterval(()=>{},1000);\n',
  );
  const dummyMain = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
  const dummyHost = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
  let markerPid;
  try {
    const payload = JSON.stringify({
      mainPid: dummyMain.pid,
      hostPid: dummyHost.pid,
      exePath: process.execPath,
      launchArgs: [markerScript, markerFile],
      logFile,
      delayMs: 100,
      exitTimeoutMs: 5000,
      childCheckMs: 800,
    });
    const helper = spawn(process.execPath, [HELPER, payload], {
      stdio: 'ignore',
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    });
    const exitCode = await new Promise((resolve) => helper.once('exit', resolve));
    const log = existsSync(logFile) ? readFileSync(logFile, 'utf8') : '';
    assert.equal(exitCode, 0, `助手应以 0 退出，实际 ${exitCode}\n日志:\n${log}`);
    assert.match(log, /Electron 主进程 \d+ 已退出/);
    assert.match(log, /旧 Host \d+ 已退出/);
    assert.match(log, /桌面版重启完成/);
    assert.ok(existsSync(markerFile), '应已通过 exePath 拉起新进程');
    const marker = JSON.parse(readFileSync(markerFile, 'utf8'));
    markerPid = marker.pid;
    assert.equal(marker.electronRunAsNode, null, '新桌面实例不能继承 ELECTRON_RUN_AS_NODE');
  } finally {
    for (const pid of [markerPid, dummyMain.pid, dummyHost.pid]) {
      if (pid) { try { process.kill(pid, 'SIGKILL'); } catch { /* 可能已退出 */ } }
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
