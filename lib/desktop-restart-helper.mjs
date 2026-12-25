// dsh-bridge 桌面版（Windows / Electron）重启助手。
//
// 为什么需要它：DSH Desktop 的 Host 是 Electron 主进程的子进程，插件无法让
// Electron 执行 app.relaunch()。旧实现只能返回「请手动退出重进」，面板上的
// 「立即重启 DSH 服务」因此点了也不会重启。
//
// 本助理由宿主在响应 RPC 之后以 detached 进程派生，顺序：
//   1. 等一会儿，让 RPC 响应先回到面板；
//   2. 结束 Electron 主进程（先于 Host，避免壳弹出 Host 崩溃恢复对话框）；
//   3. 结束仍在运行的旧 Host（若壳退出时没有一并带走它）；
//   4. 确认旧进程都消失后，用原可执行文件重新启动桌面应用（不带 ELECTRON_RUN_AS_NODE）。
// 全程写入 ~/.dsh/dsh-bridge/restart.log，失败不会静默。
//
// 用法（由 lib/index.js 组装 JSON payload）：node desktop-restart-helper.mjs '<json>'
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const payload = JSON.parse(process.argv[2] ?? '{}');
const {
  mainPid,
  hostPid,
  exePath,
  logFile,
  delayMs = 1500,
  exitTimeoutMs = 15000,
  childCheckMs = 2500,
  // 仅测试用：真实重启不传参数，等价于用户双击应用。
  launchArgs = [],
} = payload;

try { if (logFile) mkdirSync(dirname(logFile), { recursive: true }); } catch { /* 日志不可写时忽略 */ }
function log(message) {
  try { if (logFile) appendFileSync(logFile, `[${new Date().toISOString()}] [desktop-helper] ${message}\n`); } catch { /* 忽略 */ }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 进程是否仍存在（Windows 下 Node 的 signal 0 供存在性检查）。 */
function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

async function waitForExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (!isAlive(pid)) return true;
    if (Date.now() >= deadline) return false;
    await sleep(150);
  }
}

function terminate(pid) {
  try {
    process.kill(pid);
    return true;
  } catch (error) {
    if (error?.code !== 'ESRCH') log(`结束进程 ${pid} 失败：${error?.message ?? error}`);
    return false;
  }
}

async function main() {
  if (process.platform !== 'win32') {
    log(`不支持在 ${process.platform} 上自动重启桌面版，放弃本次重启（应用仍在运行）`);
    process.exit(2);
  }
  if (!Number.isSafeInteger(mainPid) || mainPid <= 0 || mainPid === process.pid
    || !Number.isSafeInteger(hostPid) || hostPid <= 0 || hostPid === mainPid
    || typeof exePath !== 'string' || !exePath) {
    log(`重启参数无效，放弃本次重启：mainPid=${String(mainPid)} hostPid=${String(hostPid)} exePath=${String(exePath)}`);
    process.exit(2);
  }
  log(`启动：mainPid=${mainPid} hostPid=${hostPid} exePath=${exePath} cwd=${process.cwd()}`);

  await sleep(Math.max(0, Number(delayMs) || 0));

  // 旧实例已经不在了（例如用户刚手动退出）→ 不再重复操作，也不另起一个实例。
  if (!isAlive(mainPid)) {
    log('Electron 主进程已退出，放弃本次重启');
    process.exit(3);
  }

  // 必须先结束 Electron 主进程：Host 先退会让壳弹出「应用意外停止」的恢复对话框。
  terminate(mainPid);
  if (!await waitForExit(mainPid, exitTimeoutMs)) {
    log(`Electron 主进程 ${mainPid} 在 ${exitTimeoutMs}ms 内未退出，放弃重启（不派生新实例，避免双开）`);
    process.exit(3);
  }
  log(`Electron 主进程 ${mainPid} 已退出`);

  if (isAlive(hostPid)) {
    terminate(hostPid);
    if (!await waitForExit(hostPid, exitTimeoutMs)) {
      log(`旧 Host ${hostPid} 仍未退出，放弃重启（不派生新实例，避免双开）`);
      process.exit(3);
    }
    log(`旧 Host ${hostPid} 已退出`);
  }

  // 给系统一点时间回收单实例锁与本机端口。
  await sleep(600);

  const env = { ...process.env };
  // 宿主环境带 ELECTRON_RUN_AS_NODE=1：不清掉的话重新拉起的会是 Node 脚本进程，
  // 桌面窗口根本不会出现。Node IPC 变量同样属于旧进程，不应传给新的桌面实例。
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_NO_ATTACH_CONSOLE;
  delete env.NODE_CHANNEL_FD;
  delete env.NODE_CHANNEL_SERIALIZATION_MODE;
  delete env.DSH_DESKTOP_NODE_EXECUTABLE;

  const spawned = await new Promise((resolve) => {
    let settled = false;
    const settle = (value) => { if (!settled) { settled = true; resolve(value); } };
    let child;
    try {
      child = spawn(exePath, Array.isArray(launchArgs) ? launchArgs : [], {
        cwd: dirname(exePath),
        env,
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      });
    } catch (error) {
      log(`重新启动桌面应用失败（同步异常）：${error?.message ?? error}`);
      settle(null);
      return;
    }
    child.once('error', (error) => {
      log(`重新启动桌面应用失败：${error?.message ?? error}`);
      settle(null);
    });
    child.once('spawn', () => {
      log(`已重新启动桌面应用：pid=${child.pid ?? '(未知)'}`);
      settle(child);
    });
  });
  if (!spawned?.pid) process.exit(4);
  spawned.unref();

  await sleep(Math.max(0, Number(childCheckMs) || 0));
  if (!isAlive(spawned.pid)) {
    log(`❌ 新桌面进程 ${spawned.pid} 启动后很快退出，请手动重新打开 DeepSeek Harness`);
    process.exit(4);
  }
  log(`✅ 桌面版重启完成，新进程 pid=${spawned.pid}`);
  process.exit(0);
}

void main().catch((error) => {
  log(`重启助手异常：${error?.stack ?? error}`);
  process.exit(1);
});
