import { spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { homedir, platform } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBridgeInsertItem, buildOfficialBridgeInsertItem, updateSetupProfilePatch, writeProfilePatchWithBackup, } from './dsh-profile.js';
import { updatePermissionDefaultPreset, writeSettingsWithBackup } from './dsh-settings.js';
import { createOfficialPairCode, pairOfficialAdmin } from './official-pairing.js';
import { installQqBridgePreset } from './qq-preset.js';
import { canAcceptUserConfirmedLogin, classifyNapcatLogin, classifyNapcatLogPaths, classifyNapcatRuntime, defaultNapcatLogDir, defaultNapcatLogPath, defaultNapcatRootPath, defaultOnebotConfigPath, tryReadOnebotToken, updateOnebotConfigFile, waitForOnebotWsEndpoint, } from './napcat.js';
import { isPromptCancelledError, parseQq, Prompter } from './prompt.js';
const ONEBOT_WS_URL = 'ws://127.0.0.1:3001';
export async function runSetup() {
    const prompt = new Prompter();
    try {
        console.log('dsh-qq-bridge setup');
        console.log('目标: Linux/WSL2 + QQ 接入 + DSH web profile\n');
        await preflightBase(prompt);
        const platform = await prompt.choice('选择 QQ 接入方式', ['NapCat / OneBot', '腾讯官方 QQ Bot'], 'NapCat / OneBot');
        if (platform === '腾讯官方 QQ Bot') {
            await runOfficialSetup(prompt);
        }
        else {
            await runNapcatSetup(prompt);
        }
    }
    catch (err) {
        if (isPromptCancelledError(err)) {
            console.log('\nsetup 已取消。');
            process.exitCode = 130;
            return;
        }
        console.error('setup failed: 配置未完成（详细诊断不回显到输出，请在本机检查后重试）。');
        process.exitCode = 1;
    }
    finally {
        prompt.close();
    }
}
async function preflightBase(prompt) {
    if (platform() !== 'linux') {
        throw new Error('第一版 setup 只支持 Linux/WSL2。其它平台请按 README 手动配置。');
    }
    const missing = ['node', 'npm', 'pnpm'].filter((cmd) => !commandExists(cmd));
    if (missing.length > 0) {
        throw new Error(`缺少命令: ${missing.join(', ')}。请先安装后再运行 setup。`);
    }
    if (!existsSync(fileURLToPath(new URL('../index.js', import.meta.url)))) {
        if (!await prompt.confirm('未找到 dist/index.js，是否运行 npm install && npm run build', true)) {
            throw new Error('缺少 dist/index.js，无法写入 DSH 插件入口。');
        }
        runChecked('npm', ['install'], toolRoot());
        runChecked('npm', ['run', 'build'], toolRoot());
    }
}
function preflightNapcat() {
    if (!commandExists('napcat')) {
        console.log(napcatCliInstallGuide());
        process.exitCode = 1;
        return false;
    }
    return true;
}
async function runNapcatSetup(prompt) {
    if (!preflightNapcat())
        return;
    const answers = await collectAnswers(prompt);
    const logPath = defaultNapcatLogPath(answers.napcatQq, answers.napcatRoot);
    const napcat = await configureNapcatEnvironment(prompt, answers.napcatQq, answers.napcatRoot);
    if (!napcat) {
        console.log('\n未能完成 NapCat / OneBot 配置。请在 NapCat WebUI 配好正向 WebSocket 后重新运行 setup。');
        process.exitCode = 1;
        return;
    }
    await configureDshProfile(answers, logPath, napcat.token);
    await configureDshSettings(answers.permissionDefault);
    if (!napcat.onebotReady) {
        console.log('\n已写入 DSH profile，但 OneBot WS 当前不可连接。');
        printNapcatRecoveryGuidance(answers.napcatQq);
        process.exitCode = 1;
        return;
    }
    printRestartDshWebGuidance(() => printVerifyGuidance(answers, '重启后请'), `如果发送 ${formatCommandExample(answers.commandPrefix, 'ping')} 后没有响应，请查看 NapCat 日志确认 QQ 是否登录成功。`);
}
export function napcatCliInstallGuide() {
    return [
        '',
        '未检测到 NapCat CLI: 当前系统没有可用的 napcat 命令。',
        '如果你要使用 NapCat / OneBot 路径，请先在 Linux / WSL2 终端执行:',
        '',
        '  cd ~',
        '  curl -o napcat.sh https://raw.githubusercontent.com/NapNeko/NapCat-Installer/main/script/install.sh',
        '  bash napcat.sh --docker n --cli y',
        '',
        '安装完成后确认命令可用:',
        '',
        '  napcat help',
        '',
        '确认可用后重新运行:',
        '',
        '  pnpm exec dsh-qq-bridge setup',
        '',
        '如果你不想安装 NapCat，请重新运行 setup 并选择“腾讯官方 QQ Bot”。',
    ].join('\n');
}
async function runOfficialSetup(prompt) {
    console.log('\n请先到这里配置你的 QQ 机器人:');
    console.log('https://q.qq.com/qqbot/dashboard/');
    console.log('确认机器人应用已创建，并准备好 AppID / AppSecret 后继续。\n');
    const answers = await collectOfficialAnswers(prompt);
    const pairCode = createOfficialPairCode();
    const pairCommand = formatCommandExample(answers.commandPrefix, `pair ${pairCode}`);
    console.log('\n开始配对腾讯官方 QQ Bot。');
    console.log('setup 会临时连接 QQBot 网关，收到一次性配对口令后自动读取你的 openid。');
    const adminOpenId = await pairOfficialAdmin({
        appId: answers.appId,
        appSecret: answers.appSecret,
        sandbox: answers.sandbox,
        pairCommand,
        onReady: () => {
            console.log(green(`请用管理员 QQ 给机器人发送: ${pairCommand}`));
        },
    });
    console.log('已收到配对消息，管理员账号已绑定（不回显 openid）。');
    await configureOfficialDshProfile(answers, adminOpenId);
    await configureDshSettings(answers.permissionDefault);
    printRestartDshWebGuidance(() => printOfficialVerifyGuidance(answers, '重启后请'), `如果发送 ${formatCommandExample(answers.commandPrefix, 'ping')} 后没有响应，请查看 DSH web 日志和 QQ 开放平台机器人状态。`);
}
async function collectAnswers(prompt) {
    const napcatQq = await promptQq(prompt, '请输入DSH用于登陆后台的QQ号');
    const common = await collectCommonAnswers(prompt);
    const selfLogEnabled = await prompt.confirm('是否使用单号模式（自己给自己发消息）', false);
    const senderQq = selfLogEnabled ? napcatQq : await promptQq(prompt, '请输入发送指令的QQ号');
    const napcatRoot = await resolveNapcatRoot(prompt);
    return { ...common, napcatQq, senderQq, selfLogEnabled, napcatRoot };
}
async function collectOfficialAnswers(prompt) {
    const common = await collectCommonAnswers(prompt);
    const appId = await promptRequiredText(prompt, 'QQ 开放平台 AppID');
    const appSecret = await promptRequiredPassword(prompt, 'QQ 开放平台 AppSecret');
    const sandbox = await prompt.confirm('是否使用 QQ 开放平台沙箱环境', false);
    return { ...common, appId, appSecret, sandbox };
}
async function collectCommonAnswers(prompt) {
    const commandPrefix = await prompt.text('设置发送指令时的前缀（默认空: 不需要前缀，白名单用户的所有消息都会进入 Agent）', '');
    const model = await prompt.choice('选择模型', ['deepseek-v4-flash', 'deepseek-v4-pro'], 'deepseek-v4-flash');
    // 默认给专门的空白工作区，不能默认整个用户主目录（远程会话不应天然覆盖私人文件）。
    const defaultAgentCwd = join(homedir(), '.dsh-qq-bridge', 'workspace');
    await mkdir(defaultAgentCwd, { recursive: true, mode: 0o700 });
    const agentCwd = await promptAgentWorkspace(prompt, 'QQ Agent 默认工作目录', defaultAgentCwd);
    const permissionDefault = await promptPermissionDefault(prompt);
    return { commandPrefix, model, agentCwd, permissionDefault };
}
async function promptRequiredText(prompt, label) {
    while (true) {
        const value = await prompt.text(label);
        if (value.trim())
            return value.trim();
        console.log(`${label} 不能为空。`);
    }
}
async function promptPermissionDefault(prompt) {
    console.log('\n选择后续新建 DSH Web 会话的默认权限:');
    console.log('- workspace-write: 较安全。Agent 只能写工作区和允许的临时目录；越权操作需要审批，QQ 远程使用时可能因为等待审批而卡住。');
    console.log('- danger-full-access: 最省心但风险最高。Agent 可直接访问本机进程权限能访问的路径，且不会弹出审批；只建议在本机可信环境使用。');
    console.log('- 保持现有 settings.yaml: setup 不修改 DSH 全局默认权限；继续使用你当前的 DSH 设置。');
    return await prompt.choice('设置 permission.defaultPreset', ['workspace-write', 'danger-full-access', '保持现有 settings.yaml'], 'workspace-write');
}
async function promptQq(prompt, label) {
    while (true) {
        try {
            return parseQq(await prompt.text(label));
        }
        catch (err) {
            if (isPromptCancelledError(err))
                throw err;
            console.log(err instanceof Error ? err.message : String(err));
            console.log('请重新输入 QQ 号。');
        }
    }
}
async function promptExistingDirectory(prompt, label, fallback) {
    while (true) {
        const path = resolveUserPath(await prompt.text(label, fallback));
        if (directoryExists(path))
            return path;
        console.log('目录不存在或不可用，请重新输入。');
    }
}
async function promptAgentWorkspace(prompt, label, fallback) {
    while (true) {
        const dir = resolveUserPath(await prompt.text(label, fallback));
        // 明确拒绝把整个用户主目录作为远程 QQ Agent 的默认工作区。
        if (resolve(dir) === resolve(homedir())) {
            console.log('不能直接使用用户主目录作为 QQ Agent 工作区，请输入一个专用目录。');
            continue;
        }
        if (directoryExists(dir))
            return dir;
        console.log('目录不存在或不可用，请重新输入（可先手动创建专用空白目录）。');
    }
}
async function promptRequiredPassword(prompt, label) {
    while (true) {
        const value = await prompt.password(label);
        if (String(value).trim())
            return value.trim();
        console.log(`${label} 不能为空。`);
    }
}
async function readProfileForSetup(profilePath) {
    try {
        return await readFile(profilePath, 'utf8');
    }
    catch (e) {
        // 只有文件不存在才按空配置处理；权限/IO 错误必须中止，避免把现有配置当空覆盖。
        if (e && e.code === 'ENOENT')
            return '[]\n';
        throw new Error('无法读取现有 DSH profile，已中止写入。');
    }
}
async function resolveNapcatRoot(prompt) {
    const defaultRoot = defaultNapcatRootPath();
    if (directoryExists(defaultRoot))
        return defaultRoot;
    console.log('未找到默认 NapCat 目录，请手动输入已安装的 NapCat 根目录。');
    return promptExistingDirectory(prompt, 'NapCat 根目录', defaultRoot);
}
async function configureDshProfile(answers, logPath, token) {
    const profilePath = join(resolveDshHome(), 'profiles', 'web', 'cordis.patch.yml');
    const preset = await installQqBridgePreset(resolveDshHome());
    console.log('\n已同步 QQ 专用 agent preset。');
    const pluginName = fileURLToPath(new URL('../index.js', import.meta.url));
    const item = buildBridgeInsertItem({
        pluginName,
        wsUrl: ONEBOT_WS_URL,
        token,
        adminQq: answers.senderQq,
        commandPrefix: answers.commandPrefix,
        provider: 'deepseek-official',
        model: answers.model,
        cwd: answers.agentCwd,
        selfLogEnabled: answers.selfLogEnabled,
        selfLogPath: answers.selfLogEnabled ? logPath : undefined,
    });
    const previous = await readProfileForSetup(profilePath);
    const update = updateSetupProfilePatch(previous, item);
    console.log('\n最后一步: 写入 DSH profile（本机私有配置，含凭据请勿分享）。');
    await writeProfilePatchWithBackup(profilePath, update.content, profileBackupPath());
    console.log('已写入 profile，并在用户私有数据目录保留备份。');
    console.log('如需调整模型、前缀或 QQ 白名单，请在本机编辑该 profile 配置文件。');
}
async function configureOfficialDshProfile(answers, adminOpenId) {
    const profilePath = join(resolveDshHome(), 'profiles', 'web', 'cordis.patch.yml');
    const preset = await installQqBridgePreset(resolveDshHome());
    console.log('\n已同步 QQ 专用 agent preset。');
    const pluginName = fileURLToPath(new URL('../index.js', import.meta.url));
    const item = buildOfficialBridgeInsertItem({
        pluginName,
        appId: answers.appId,
        appSecret: answers.appSecret,
        adminOpenId,
        allowlistOpenIds: [],
        sandbox: answers.sandbox,
        commandPrefix: answers.commandPrefix,
        provider: 'deepseek-official',
        model: answers.model,
        cwd: answers.agentCwd,
    });
    const previous = await readProfileForSetup(profilePath);
    const update = updateSetupProfilePatch(previous, item);
    console.log('\n最后一步: 写入 DSH profile（本机私有配置，含凭据请勿分享）。');
    await writeProfilePatchWithBackup(profilePath, update.content, profileBackupPath());
    console.log('已写入 profile，并在用户私有数据目录保留备份。');
    console.log('如需调整模型、前缀或官方 Bot 配置，请在本机编辑该 profile 配置文件。');
}
async function configureDshSettings(permissionDefault) {
    if (permissionDefault === '保持现有 settings.yaml') {
        console.log('\n已选择保持现有 DSH 默认权限设置，跳过写入 settings.yaml。');
        return;
    }
    const settingsPath = join(resolveDshHome(), 'settings.yaml');
    let previous = '';
    try { previous = await readFile(settingsPath, 'utf8'); } catch (e) { if (!e || e.code !== 'ENOENT') throw new Error('无法读取现有 settings.yaml，已中止写入。'); }
    const update = updatePermissionDefaultPreset(previous, permissionDefault);
    console.log('\n写入 DSH 默认权限设置。');
    await writeSettingsWithBackup(settingsPath, update.content, settingsBackupPath());
    console.log('已写入 settings，并在用户私有数据目录保留备份。');
}
async function configureNapcatEnvironment(prompt, qq, napcatRoot) {
    const onebotPath = defaultOnebotConfigPath(qq, napcatRoot);
    console.log('\n第一步: 配置 NapCat 环境');
    let status = inspectNapcat(qq, napcatRoot);
    printNapcatStatus(status);
    if (status.runtime === 'not-running') {
        console.log('NapCat 未启动，正在尝试启动…');
        spawnSync('napcat', ['start', String(qq)], { stdio: 'ignore' });
        status = inspectNapcat(qq, napcatRoot);
        printNapcatStatus(status);
    }
    await waitForNapcatLogin(prompt, qq, napcatRoot, status);
    const token = await prepareOnebot(prompt, onebotPath);
    if (!token)
        return null;
    console.log('\n正在检查本机 OneBot WS 连接…');
    const endpoint = await waitForOnebotWsEndpoint({
        wsUrl: ONEBOT_WS_URL,
        token,
        timeoutMs: 15000,
    });
    if (endpoint.ok) {
        console.log('OneBot WS 连接检查通过。');
        return { token, onebotReady: true };
    }
    console.warn('OneBot WS 连接检查失败（详细诊断不在此处显示，请在本机检查 NapCat 状态）。');
    return { token, onebotReady: false };
}
async function prepareOnebot(prompt, configPath) {
    console.log('\n正在配置 OneBot 正向 WebSocket…');
    try {
        const update = await updateOnebotConfigFile(configPath);
        console.log('OneBot 配置已读取/更新（不在终端回显监听地址与 token）。');
        if (update.changed) {
            console.log('已更新 NapCat OneBot 配置。');
            if (await prompt.confirm('是否执行 napcat restart 让 OneBot 配置生效', true)) {
                const qq = /onebot11_(\d+)\.json$/.exec(configPath)?.[1];
                if (qq)
                    spawnSync('napcat', ['restart', qq], { stdio: 'ignore' });
            }
        }
        return update.token;
    }
    catch (err) {
        if (isPromptCancelledError(err))
            throw err;
        console.warn('自动配置 OneBot 失败（详细诊断不在此处显示）。');
        console.log('\n请改用 NapCat WebUI 手动开启:');
        console.log('  正向 WebSocket / Forward WebSocket');
        console.log('  监听地址: 127.0.0.1');
        console.log('  端口: 3001');
        console.log('  access token: 设置一个随机 token；setup 会把它写入 DSH profile');
        if (await prompt.confirm('已经在 WebUI 中手动配置完成了吗', false)) {
            const token = await tryReadOnebotToken(configPath);
            if (token)
                return token;
            const typed = await prompt.password('请输入 OneBot access token（输入不回显）');
            return typed || null;
        }
        return null;
    }
}
function inspectNapcat(qq, napcatRoot) {
    const status = spawnSync('napcat', ['status', String(qq)], { encoding: 'utf8' });
    const output = [status.stdout, status.stderr].filter(Boolean).join('\n').trim();
    return {
        runtime: classifyNapcatRuntime(status.status, output, qq),
        login: classifyNapcatLogin(output),
        logState: classifyNapcatLogPaths({
            rootExists: existsSync(napcatRoot),
            logDirExists: existsSync(defaultNapcatLogDir(napcatRoot)),
            accountLogExists: existsSync(defaultNapcatLogPath(qq, napcatRoot)),
        }),
        output,
    };
}
async function waitForNapcatLogin(prompt, qq, napcatRoot, initialStatus) {
    let status = initialStatus;
    while (true) {
        printNapcatLogGuidance(qq, napcatRoot, status.logState);
        const action = await prompt.choice('是否已打开日志并完成扫码登录', ['是', '二维码过期'], '是');
        if (action === '二维码过期') {
            restartNapcatForQr(qq);
            status = inspectNapcat(qq, napcatRoot);
            printNapcatStatus(status);
            continue;
        }
        if (action !== '是') {
            console.log('请选择 1 或 2。');
            continue;
        }
        status = inspectNapcat(qq, napcatRoot);
        printNapcatStatus(status);
        if (canAcceptUserConfirmedLogin(status)) {
            console.log('已确认 NapCat 登录成功。');
            if (status.login === 'unknown') {
                console.log('napcat status 未明确输出登录状态；已根据“进程运行 + 当前 QQ 日志存在 + 你的确认”继续。');
            }
            return;
        }
        if (status.runtime === 'not-running') {
        console.log('NapCat 当前未启动，正在尝试启动…');
        spawnSync('napcat', ['start', String(qq)], { stdio: 'ignore' });
            status = inspectNapcat(qq, napcatRoot);
            printNapcatStatus(status);
        }
        console.log(green('尚未确认登录成功。请继续打开日志扫码；如果二维码过期，请选择“二维码过期”。'));
    }
}
function printNapcatStatus(status) {
    // 不把 napcat 原始输出整段打到终端（可能含账号、设备信息、本机路径）；只给分类后的固定提示。
    if (status.runtime === 'running' && status.login === 'not-logged-in') {
        console.log('识别结果: NapCat 已启动，但看起来尚未登录。');
    }
    else if (status.runtime === 'running') {
        console.log('识别结果: NapCat 已启动。登录状态请以日志为准。');
    }
    else if (status.runtime === 'not-running') {
        console.log('识别结果: NapCat 未启动。');
    }
    else {
        console.log('识别结果: NapCat 状态不明确。');
    }
}
function printNapcatLogGuidance(qq, napcatRoot, state) {
    const rootPath = napcatRoot;
    const logDir = defaultNapcatLogDir(napcatRoot);
    const logPath = defaultNapcatLogPath(qq, napcatRoot);
    console.log('\n请打开 NapCat 登录日志，按日志里的二维码扫码登录。');
    console.log(green('提示: 日志中可能有多个二维码，请拉到最后一个二维码扫码。'));
    if (state === 'missing-root') {
        console.log('未找到 NapCat 目录。');
        console.log('请确认 NapCat 已安装，或先执行 README 中的 NapCat 安装步骤。');
    }
    else if (state === 'missing-log-dir') {
        console.log('未找到 NapCat 日志目录。');
        console.log('请确认 NapCat 已启动过，或重新执行 napcat start。');
    }
    else if (state === 'missing-account-log') {
        console.log('未找到当前账号的日志文件。');
        console.log('这通常表示 QQ 号不匹配、NapCat 尚未为该账号启动，或日志还没生成。');
    }
    else {
        console.log('日志文件已就绪，请在本机终端运行 napcat log 查看。');
    }
}
function printNapcatRecoveryGuidance(qq) {
    console.log('请先让 NapCat 稳定运行，再手动重启 DSH web。常用命令:');
    console.log('  napcat status <你的 QQ 号>');
    console.log('  napcat start <你的 QQ 号>');
    console.log('  napcat log <你的 QQ 号>');
    console.log('确认日志中出现 OneBot WebSocket 服务已启动后，再重启 dsh web。');
    console.log('如果日志中出现 Electron / X connection / FATAL，请先处理 NapCat 进程崩溃或图形环境问题。');
}
function restartNapcatForQr(qq) {
    console.log('二维码过期，正在重启 NapCat…');
    const restart = spawnSync('napcat', ['restart', String(qq)], { stdio: 'ignore' });
    if (restart.status === 0)
        return;
    console.log('napcat restart 未成功，正在尝试重新启动…');
    spawnSync('napcat', ['start', String(qq)], { stdio: 'ignore' });
}
function printVerifyGuidance(answers, prefix = '请') {
    if (answers.selfLogEnabled) {
        console.log(`${prefix}在 QQ 给自己发送: ${formatCommandExample(answers.commandPrefix, 'ping')}`);
        return;
    }
    console.log(`${prefix}用刚才填写的发送账号给机器人账号发送: ${formatCommandExample(answers.commandPrefix, 'ping')}`);
}
function printOfficialVerifyGuidance(answers, prefix = '请') {
    console.log(`${prefix}用刚才配对的 QQ 给官方机器人发送: ${formatCommandExample(answers.commandPrefix, 'ping')}`);
}
function printRestartDshWebGuidance(printVerify, noResponseHint) {
    console.log('\nsetup 已写入新的 QQ bridge 配置。');
    console.log('请手动重启 dsh web 后再验证 QQ 消息。');
    printVerify();
    console.log(noResponseHint);
    printSetupRefreshGuidance();
}
function formatCommandExample(commandPrefix, payload) {
    const prefix = commandPrefix.trim();
    return prefix ? `${prefix} ${payload}` : payload;
}
function printSetupRefreshGuidance() {
    console.log(yellow('如果重新 setup、重新配置 OneBot token、重配 NapCat、或更换 QQ Bot 应用，请重新运行 setup 更新配置。'));
}
function commandExists(cmd) {
    return spawnSync('sh', ['-lc', `command -v ${shellQuote(cmd)}`], { stdio: 'ignore' }).status === 0;
}
function runChecked(cmd, args, cwd) {
    // 固定工作目录为插件包根，避免在调用者当前目录执行无关项目的 npm 生命周期脚本。
    const result = spawnSync(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], cwd: cwd ?? toolRoot(), encoding: 'utf8' });
    if (result.status !== 0)
        throw new Error(`${cmd} failed`);
}
function resolveDshHome() {
    return process.env.DSH_HOME ? resolve(process.env.DSH_HOME) : join(homedir(), '.dsh');
}
function privateBackupDir() { return join(resolveDshHome(), 'backups', 'dsh-qq-bridge'); }
function profileBackupPath() {
    // 备份放用户私有 DSH 目录，绝不写进源码/发布树（旧 profile 可能含 QQ、token 等凭据）。
    return join(privateBackupDir(), `cordis.patch.yml.${Date.now()}.bak`);
}
function settingsBackupPath() {
    return join(privateBackupDir(), `settings.yaml.${Date.now()}.bak`);
}
function toolRoot() {
    return fileURLToPath(new URL('../../', import.meta.url));
}
function resolveUserPath(path) {
    if (path === '~')
        return homedir();
    if (path.startsWith('~/'))
        return resolve(homedir(), path.slice(2));
    return resolve(path);
}
function directoryExists(path) {
    try {
        return statSync(path).isDirectory();
    }
    catch {
        return false;
    }
}
function shellQuote(input) {
    return `'${input.replace(/'/g, `'\\''`)}'`;
}
function green(text) {
    return `\x1b[32m${text}\x1b[0m`;
}
function yellow(text) {
    return `\x1b[33m${text}\x1b[0m`;
}
