import { closeSync, openSync, existsSync } from 'node:fs';
import { lstat, mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
// 运行状态放在仅当前用户可读写的私有目录（0700），不再使用所有人可写的共享 /tmp 固定文件名。
export const DSH_WEB_RUN_DIR = process.env.DSH_QQ_BRIDGE_RUN_DIR || join(homedir(), '.dsh-qq-bridge', 'run');
export const DSH_WEB_LOG_PATH = join(DSH_WEB_RUN_DIR, 'dsh-web.log');
export const DSH_WEB_PID_PATH = join(DSH_WEB_RUN_DIR, 'dsh-web.pid');
async function ensurePrivateRunDir() { await mkdir(DSH_WEB_RUN_DIR, { recursive: true, mode: 0o700 }); }
export async function startDshWebBackground(options) {
    const logPath = options.logPath ?? DSH_WEB_LOG_PATH;
    const port = options.port ?? 3080;
    const url = `http://127.0.0.1:${port}`;
    const cwdStat = await stat(options.cwd).catch(() => null);
    if (!cwdStat?.isDirectory())
        throw new Error('DSH working directory does not exist');
    const command = await resolveDshCommand(options.cwd);
    const existingPid = await readLivePidFile();
    if (await isHttpReachable(url)) {
        return { pid: existingPid, pidFile: DSH_WEB_PID_PATH, logPath, alreadyRunning: true, ready: true, url, command: command.display };
    }
    if (existingPid !== null && isProcessAlive(existingPid)) {
        const ready = await waitForHttpReachable(url, options.startupTimeoutMs ?? 30_000);
        return { pid: existingPid, pidFile: DSH_WEB_PID_PATH, logPath, alreadyRunning: true, ready, url, command: command.display };
    }
    await ensurePrivateRunDir();
    await mkdir(dirname(logPath), { recursive: true, mode: 0o700 }).catch(() => undefined);
    const logFd = openSync(logPath, 'a', 0o600);
    const child = (() => {
        try {
            return spawnDshWeb(options.cwd, command, logFd);
        }
        finally {
            closeSync(logFd);
        }
    })();
    if (child.pid !== undefined) {
        await writeFile(DSH_WEB_PID_PATH, `${child.pid}\n`, { encoding: 'utf8', mode: 0o600 });
    }
    child.unref();
    const ready = await waitForHttpReachable(url, options.startupTimeoutMs ?? 30_000);
    return { pid: child.pid ?? null, pidFile: DSH_WEB_PID_PATH, logPath, alreadyRunning: false, ready, url, command: command.display };
}
export async function getDshWebStatus(port = 3080) {
    const url = `http://127.0.0.1:${port}`;
    const pid = await readPidFile();
    const processAlive = pid !== null && isProcessAlive(pid);
    return {
        pid,
        pidFile: DSH_WEB_PID_PATH,
        logPath: DSH_WEB_LOG_PATH,
        processAlive,
        reachable: await isHttpReachable(url),
        url,
    };
}
export async function stopDshWeb() {
    const pid = await readPidFile();
    if (pid === null)
        return { pid, stopped: false, message: '未找到可验证的 DSH web 进程记录。' };
    if (!isProcessAlive(pid)) {
        await unlink(DSH_WEB_PID_PATH).catch(() => undefined);
        return { pid, stopped: true, message: `pid ${pid} 已不存在，已清理 pid 文件。` };
    }
    process.kill(pid, 'SIGTERM');
    const stopped = await waitForProcessExit(pid, 5_000);
    if (stopped) {
        await unlink(DSH_WEB_PID_PATH).catch(() => undefined);
        return { pid, stopped: true, message: `已停止 DSH web: ${pid}` };
    }
    return { pid, stopped: false, message: `已发送 SIGTERM，但 pid ${pid} 仍在运行；可检查日志后手动 kill。` };
}
export function tailDshWebLog() {
    const result = spawnSync('tail', ['-n', '120', '-f', DSH_WEB_LOG_PATH], { stdio: 'inherit' });
    return result.status;
}
async function resolveDshCommand(cwd) {
    const sourceEntry = join(cwd, 'apps', 'cli', 'src', 'bin.ts');
    if (await isFile(sourceEntry)) {
        return {
            cmd: process.execPath,
            args: ['--import', 'tsx/esm', 'apps/cli/src/bin.ts', 'web'],
            display: 'node --import tsx/esm apps/cli/src/bin.ts web',
        };
    }
    const builtEntry = join(cwd, 'apps', 'cli', 'lib', 'bin.js');
    if (await isFile(builtEntry)) {
        return {
            cmd: process.execPath,
            args: ['apps/cli/lib/bin.js', 'web'],
            display: 'node apps/cli/lib/bin.js web',
        };
    }
    return {
        cmd: 'pnpm',
        args: ['dsh', 'web'],
        display: 'pnpm dsh web',
    };
}
function spawnDshWeb(cwd, command, logFd) {
    return spawn(command.cmd, command.args, {
        cwd,
        detached: true,
        stdio: ['ignore', logFd, logFd],
        env: {
            ...process.env,
        },
    });
}
async function isFile(path) {
    const s = await stat(path).catch(() => null);
    return s?.isFile() ?? false;
}
async function readPidFile() {
    // 拒绝符号链接/非普通文件；只接受纯数字 PID；PID 必须存活且经 /proc 核验确属 DSH web 相关进程后才可用于 stop。
    try {
        const st = await lstat(DSH_WEB_PID_PATH);
        if (st.isSymbolicLink() || !st.isFile()) return null;
        const text = await readFile(DSH_WEB_PID_PATH, 'utf8');
        if (!/^\d{1,10}\s*$/.test(text)) return null;
        const pid = Number.parseInt(text.trim(), 10);
        if (!Number.isSafeInteger(pid) || pid <= 0 || !isProcessAlive(pid)) return null;
        if (!(await isLikelyDshWeb(pid))) return null;
        return pid;
    }
    catch { return null; }
}
async function isLikelyDshWeb(pid) {
    // Linux：/proc 存在时按命令行核验（dsh web / apps/cli / tsx）；/proc 不可用（如 Windows/macOS）时只信任私有目录中的存活 PID。
    if (!existsSync('/proc')) return true;
    try {
        const raw = await readFile(`/proc/${pid}/cmdline`, 'utf8');
        const cmd = raw.replace(/\0/g, ' ').toLowerCase();
        return /dsh/.test(cmd) && /(web|apps\/cli|bin\.ts|bin\.js)/.test(cmd);
    }
    catch { return false; }
}
async function readLivePidFile() {
    const pid = await readPidFile();
    return pid !== null && isProcessAlive(pid) ? pid : null;
}
function isProcessAlive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    }
    catch {
        return false;
    }
}
async function isHttpReachable(url) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 600);
    try {
        await fetch(url, {
            method: 'GET',
            signal: controller.signal,
        });
        return true;
    }
    catch {
        return false;
    }
    finally {
        clearTimeout(timeout);
    }
}
async function waitForHttpReachable(url, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (await isHttpReachable(url))
            return true;
        await sleep(500);
    }
    return false;
}
function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
async function waitForProcessExit(pid, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (!isProcessAlive(pid))
            return true;
        await sleep(200);
    }
    return !isProcessAlive(pid);
}
