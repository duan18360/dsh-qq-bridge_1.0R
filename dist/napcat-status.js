import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { WebSocket } from 'ws';
import { classifyNapcatLogin, classifyNapcatLogPaths, classifyNapcatRuntime, defaultNapcatLogDir, defaultNapcatLogPath, defaultNapcatRootPath, defaultOnebotConfigPath, extractRunningNapcatQqs, tryReadOnebotServer, updateOnebotConfigFile, } from './cli/napcat.js';
import { napcatCliInstallGuide } from './cli/setup.js';
import { napcatScanEnv } from './napcat-recovery.js';
const DEFAULT_ONEBOT_WS_URL = 'ws://127.0.0.1:3001';
export async function inspectNapcatSettings(options = {}) {
    const base = inspectNapcatRuntimeForSettings(options);
    if (base !== undefined)
        return base;
    const spawn = options.spawn ?? spawnSync;
    const rootPath = typeof options.rootPath === 'string' && options.rootPath.trim()
        ? options.rootPath.trim()
        : defaultNapcatRootPath();
    const adminQq = normalizeAdminQq(options.adminQq);
    if (adminQq === undefined)
        throw new Error('internal NapCat status error: missing QQ after validation');
    const status = inspectNapcat(adminQq, rootPath, spawn);
    const commands = napcatCommands(adminQq);
    const onebotConfigPath = defaultOnebotConfigPath(adminQq, rootPath);
    const onebot = await tryReadOnebotServer(onebotConfigPath);
    const probedLogin = onebot === null
        ? 'not-logged-in'
        : await (options.serverConnectivityProbe ?? probeOnebotServerConnectivity)(onebot, adminQq);
    const login = settingsLoginState(probedLogin);
    return {
        state: 'ready',
        installed: true,
        runtime: status.runtime,
        login,
        logState: status.logState,
        onebot: onebot === null ? undefined : onebotStatus(onebot),
        commands,
        message: onebot === null
            ? 'NapCat 已启动。保存配置时会自动配置 OneBot；若发送 "ping" 后没反应，请查看日志确认是否已登录。'
            : 'NapCat 已启动，OneBot 配置已检测到。保存配置会刷新本机 OneBot 配置。',
    };
}
function probeOnebotServerConnectivity(onebot, expectedQq) {
    return new Promise((resolve) => {
        // token 只允许通过 wss 或本机 loopback 的 ws 发送，拒绝把 Bearer 凭据明文发往非本机地址。
        try {
            const u = new URL(`ws://${onebot.host}:${onebot.port}`);
            const loop = u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]' || u.hostname === '::1';
            if (!loop) return resolve('not-logged-in');
        } catch { return resolve('not-logged-in'); }
        let settled = false;
        let ws;
        let phase = 'account';
        const uid = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
        const send = (action) => { try { ws?.send(JSON.stringify({ action, params: {}, echo: `${phase}_${uid}` })); } catch { finish('not-logged-in'); } };
        const finish = (state) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            try {
                ws?.close();
            }
            catch { /* noop */ }
            resolve(state);
        };
        const timer = setTimeout(() => finish('not-logged-in'), 2500);
        try {
            const token = onebot.token.trim();
            ws = new WebSocket(`ws://${onebot.host}:${onebot.port}`, {
                headers: token ? { Authorization: `Bearer ${token}` } : undefined,
            });
        }
        catch {
            finish('not-logged-in');
            return;
        }
        // 设置页的“登录状态”表示 OneBot 服务联通状态。握手成功说明端点已启动、
        // 进一步用 get_login_info 核对确实以期望的 QQ 号登录，再用 get_status 确认在线；不发送任何 QQ 聊天消息。
        ws.once('open', () => send('get_login_info'));
        ws.on('message', (raw) => {
            try {
                const response = JSON.parse(raw.toString());
                if (response.echo !== `${phase}_${uid}`) return;
                if (response.status !== 'ok' || response.retcode !== 0) return finish('not-logged-in');
                if (phase === 'account') {
                    if (Number(response.data?.user_id) !== Number(expectedQq)) return finish('not-logged-in');
                    phase = 'status'; send('get_status');
                } else finish(response.data?.online === true ? 'logged-in' : 'not-logged-in');
            } catch { /* 忽略无关/畸形事件 */ }
        });
        ws.once('error', () => finish('not-logged-in'));
        ws.once('close', () => finish('not-logged-in'));
        ws.once('unexpected-response', () => finish('not-logged-in'));
    });
}
export async function setupNapcatForSettings(options = {}) {
    const spawn = options.spawn ?? spawnSync;
    const rootPath = typeof options.rootPath === 'string' && options.rootPath.trim()
        ? options.rootPath.trim()
        : defaultNapcatRootPath();
    const adminQq = normalizeAdminQq(options.adminQq);
    const onebotConfigPath = adminQq === undefined ? undefined : defaultOnebotConfigPath(adminQq, rootPath);
    const base = inspectNapcatRuntimeForSettings(options);
    if (base?.state === 'not-installed')
        throw new Error(base.message);
    if (base?.state === 'needs-admin')
        throw new Error(base.message);
    if (adminQq === undefined)
        throw new Error('请输入 NapCat 登录 QQ。');
    const status = inspectNapcat(adminQq, rootPath, spawn);
    let targetWasRunning = status.runtime === 'running';
    if (!targetWasRunning) {
        // A target-specific status can miss a background instance; check the full listing before starting.
        const background = spawn('napcat', ['status'], { encoding: 'utf8', timeout: 3000 });
        const runningQqs = parseRunningQqs([background.stdout, background.stderr].filter(Boolean).join('\n'));
        status.runningQqs = [...new Set([...status.runningQqs, ...runningQqs])];
        targetWasRunning = status.runningQqs.includes(adminQq);
    }
    const stoppedQqs = [];
    let started = false;
    if (!targetWasRunning) {
        // 绝不自动停止其他正在运行的 QQ/NapCat 实例：检测到冲突时拒绝并让操作者在本机自行确认、手动处理。
        if (status.runningQqs.some((qq) => qq !== adminQq))
            throw new Error('检测到其他 NapCat 账号实例正在运行；为避免影响其他账号，请先在本机手动确认并停止后再试。');
        let start = startNapcat(adminQq, spawn);
        if (!start.ok && isNapcatMultiInstanceBlock(start.output))
            throw new Error('检测到其他 NapCat 实例阻止启动；请先在本机手动确认并停止冲突实例后再试。');
        if (!start.ok) {
            throw new Error('NapCat 未启动，且自动启动失败。请在本机终端手动启动 NapCat 后重试。');
        }
        started = true;
        if (onebotConfigPath === undefined || !await waitForOnebotConfigFile(onebotConfigPath, {
            timeoutMs: options.onebotConfigWaitMs,
            retryIntervalMs: options.onebotConfigRetryIntervalMs,
        })) {
            throw new Error(missingOnebotConfigMessage(adminQq, true, rootPath));
        }
    }
    const configPath = onebotConfigPath ?? defaultOnebotConfigPath(adminQq, rootPath);
    if (!existsSync(configPath)) {
        throw new Error(missingOnebotConfigMessage(adminQq, base?.state === 'not-running', rootPath));
    }
    const update = await updateOnebotConfigFile(configPath).catch((err) => {
        if (isMissingFileError(err)) {
            throw new Error(missingOnebotConfigMessage(adminQq, base?.state === 'not-running', rootPath));
        }
        throw new Error('无法写入 OneBot 配置（详细诊断已脱敏，不在此处显示）。');
    });
    const shouldRestart = targetWasRunning || update.changed;
    const restart = shouldRestart ? restartNapcat(adminQq, spawn) : { ok: true, output: '' };
    if (!restart.ok) {
        throw new Error('OneBot 配置已写入，但重启 NapCat 失败；请在本机终端手动重启后重试。');
    }
    const nextStatus = started || shouldRestart ? inspectNapcat(adminQq, rootPath, spawn) : status;
    const commands = napcatCommands(adminQq);
    return {
        state: 'ready',
        installed: true,
        runtime: nextStatus.runtime,
        login: settingsLoginState(nextStatus.login),
        logState: nextStatus.logState,
        onebot: onebotStatus(update.server),
        onebotChanged: update.changed,
        napcatStarted: started,
        napcatRestarted: shouldRestart,
        commands,
        message: `已完成 NapCat/OneBot 配置。${started || shouldRestart ? '进程已启动或重启，' : ''}${napcatLogReviewMessage(adminQq, rootPath, 'ensure')}`,
    };
}
function inspectNapcatRuntimeForSettings(options) {
    const spawn = options.spawn ?? spawnSync;
    const rootPath = typeof options.rootPath === 'string' && options.rootPath.trim()
        ? options.rootPath.trim()
        : defaultNapcatRootPath();
    if (!napcatCommandExists(spawn)) {
        return {
            state: 'not-installed',
            installed: false,
            commands: napcatCliInstallGuide().split('\n').filter(Boolean),
            message: '未检测到 NapCat CLI。请先安装 NapCat，再回到这里刷新状态。',
        };
    }
    const adminQq = normalizeAdminQq(options.adminQq);
    if (adminQq === undefined) {
        return {
            state: 'needs-admin',
            installed: true,
            commands: ['napcat help'],
            message: '请输入 NapCat 登录 QQ 后检测 NapCat 运行状态。',
        };
    }
    const status = inspectNapcat(adminQq, rootPath, spawn);
    const commands = napcatCommands(adminQq);
    if (status.runtime !== 'running') {
        return {
            state: 'not-running',
            installed: true,
            runtime: status.runtime,
            login: settingsLoginState(status.login),
            logState: status.logState,
            commands,
            message: 'NapCat 未启动。请点击“启动 NapCat”由插件启动，或在本机终端手动启动。',
        };
    }
    return undefined;
}
function napcatCommandExists(spawn) {
    const result = spawn('napcat', ['help'], { encoding: 'utf8', timeout: 3000 });
    const err = result.error;
    return err?.code !== 'ENOENT';
}
function normalizeAdminQq(value) {
    const text = String(value ?? '').trim();
    if (!/^\d+$/.test(text))
        return undefined;
    const number = Number(text);
    return Number.isSafeInteger(number) && number > 0 ? number : undefined;
}
function inspectNapcat(qq, napcatRoot, spawn) {
    const status = spawn('napcat', ['status', String(qq)], { encoding: 'utf8', timeout: 3000 });
    const output = cleanNapcatCommandOutput([status.stdout, status.stderr].filter(Boolean).join('\n'));
    return {
        runtime: classifyNapcatRuntime(status.status, output, qq),
        runningQqs: parseRunningQqs(output),
        login: classifyNapcatLogin(output),
        logState: classifyNapcatLogPaths({
            rootExists: existsSync(napcatRoot),
            logDirExists: existsSync(defaultNapcatLogDir(napcatRoot)),
            accountLogExists: existsSync(defaultNapcatLogPath(qq, napcatRoot)),
        }),
        output,
    };
}
function napcatCommands(qq) {
    return [
        'napcat status <你的QQ号>',
        'napcat start <你的QQ号>',
        'napcat log <你的QQ号>',
    ];
}
function startNapcat(qq, spawn) {
    const result = spawn('napcat', ['start', String(qq)], { encoding: 'utf8', timeout: 15000, env: napcatScanEnv() });
    const output = cleanNapcatCommandOutput([result.stdout, result.stderr].filter(Boolean).join('\n'));
    return {
        ok: result.status === 0,
        output,
    };
}
function stopNapcatAll(spawn) {
    const result = spawn('napcat', ['stop'], { encoding: 'utf8', timeout: 15000 });
    const output = cleanNapcatCommandOutput([result.stdout, result.stderr].filter(Boolean).join('\n'));
    return {
        ok: result.status === 0,
        output,
    };
}
function stopNapcatQq(qq, spawn) {
    const result = spawn('napcat', ['stop', String(qq)], { encoding: 'utf8', timeout: 15000 });
    const output = cleanNapcatCommandOutput([result.stdout, result.stderr].filter(Boolean).join('\n'));
    return { ok: result.status === 0, output };
}
function stopNapcatQqBeforeStart(runningQq, targetQq, spawn) {
    const stop = stopNapcatQq(runningQq, spawn);
    if (stop.ok || isBenignNapcatStopFailure(stop.output))
        return;
    throw new Error('切换到目标账号前停止其他 NapCat 实例失败（详细诊断已脱敏，不在此处显示）。');
}
function stopNapcatBeforeStart(qq, spawn) {
    const stop = stopNapcatAll(spawn);
    if (stop.ok || isBenignNapcatStopFailure(stop.output))
        return;
    throw new Error('切换到目标账号前执行 napcat stop 失败，请在本机终端手动确认 NapCat 状态后再保存配置。');
}
function missingOnebotConfigMessage(qq, _startAttempted, rootPath) {
    return napcatLogReviewMessage(qq, rootPath, 'scan');
}
function napcatLogReviewMessage(qq, rootPath, mode) {
    const suffix = mode === 'scan' ? '扫码登陆。' : '确保已经扫码登陆。';
    // 不把本机日志绝对路径或登录 QQ 号返回给设置页；提示用户在本机终端查看 NapCat 登录日志。
    return `已启动 NapCat 进程，请在本机终端查看 NapCat 登录日志（napcat log），${suffix}`;
}
function isMissingFileError(err) {
    return Boolean(err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT');
}
function restartNapcat(qq, spawn) {
    const result = spawn('napcat', ['restart', String(qq)], { encoding: 'utf8', timeout: 15000, env: napcatScanEnv() });
    const output = cleanNapcatCommandOutput([result.stdout, result.stderr].filter(Boolean).join('\n'));
    return {
        ok: result.status === 0,
        output,
    };
}
function onebotStatus(server) {
    return {
        // 不向设置页/调用方回传连接地址、完整 token 或任何 token 片段。
        wsConfigured: !!(server.host && server.port),
        hasToken: typeof server.token === 'string' && server.token.trim().length > 0,
        enabled: server.enable,
    };
}
function previewSecret(value) {
    const trimmed = value.trim();
    if (trimmed.length <= 8)
        return trimmed ? '********' : '';
    return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
}
async function waitForOnebotConfigFile(configPath, options = {}) {
    const timeoutMs = options.timeoutMs ?? 15000;
    const retryIntervalMs = options.retryIntervalMs ?? 500;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() <= deadline) {
        if (existsSync(configPath))
            return true;
        if (Date.now() >= deadline)
            break;
        await sleep(Math.min(retryIntervalMs, Math.max(0, deadline - Date.now())));
    }
    return existsSync(configPath);
}
function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
function parseRunningQqs(output) {
    return extractRunningNapcatQqs(output)
        .map((value) => Number(value))
        .filter((value) => Number.isSafeInteger(value) && value > 0);
}
function cleanNapcatCommandOutput(output) {
    return output.replace(/\u001b\[[0-9;]*m/g, '').trim();
}
function isNapcatMultiInstanceBlock(output) {
    const text = cleanNapcatCommandOutput(output).toLowerCase();
    return /检测到[^\n\r]*napcat[^\n\r]*实例/i.test(text)
        || text.includes('禁止多开')
        || text.includes('请先使用')
        || /multiple[^\n\r]+napcat[^\n\r]+instances?/.test(text);
}
function isBenignNapcatStopFailure(output) {
    const text = cleanNapcatCommandOutput(output).toLowerCase();
    return text.includes('not running')
        || text.includes('no napcat')
        || text.includes('没有 napcat')
        || text.includes('没有运行')
        || text.includes('未运行')
        || text.includes('已停止');
}
function settingsLoginState(state) {
    return state === 'logged-in' ? 'logged-in' : 'not-logged-in';
}
