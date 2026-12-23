import { OnebotClient, WsTransport } from './onebot/client.js';
import { randomUUID } from 'node:crypto';
import { MessageRouter } from './router.js';
import { AccessGate } from './security.js';
import { AgentRpcHandler } from './handlers/agent.js';
import { DshAgentExecutor } from './handlers/dsh-executor.js';
import { DIR_COMMAND, resolveUserPath } from './handlers/directory.js';
import { createSetCwdControlHandler, createNewSessionControlHandler, createSetModelControlHandler, createSetPermissionControlHandler, createSetReasoningEffortControlHandler, QqControlDispatcher, } from './handlers/control.js';
import { createSaveMemoControlHandler, LazyCustomMemoryStore } from './handlers/custom-memory.js';
import { createScheduleTaskControlHandler, InMemoryTaskScheduler } from './handlers/scheduler.js';
import { BridgeControlHandler, installBridgeModelSelection, HELP_COMMAND, MODEL_COMMAND, MODELS_COMMAND, NEW_SESSION_COMMAND, PERMISSION_COMMAND, PERMISSIONS_COMMAND, REASONING_EFFORT_COMMAND, } from './handlers/model-control.js';
import { ShellHandler } from './handlers/shell.js';
import { DshQqBridgeConfig } from './config.js';
import { NapcatSelfLogInput } from './inputs/napcat-log.js';
import { homedir } from 'node:os';
import { TencentOfficialBotClient } from './official/client.js';
import { QqInteractionBridge } from './interactions.js';
import { DshWebActivityGate } from './web-activity.js';
import { installQqBridgeSettings } from './settings.js';
import { isNapcatSelfKeepAliveMessage } from './onebot/self-keepalive.js';
import { NapcatRecovery } from './napcat-recovery.js';
import { probeNapcatLogin } from './napcat-tags.js';
import { createExternalControlStore, acceptOwnerControl } from './external/dsh-externalctl.mjs';
import { createReasoningSettings } from './external/external-reasoning.mjs';
/**
 * Cordis 插件入口(Host 侧)。
 * M3:每个 QQ 会话持有常驻 DSH live agent,实现多轮上下文。
 * 依赖:agentLoop / agentPresets / sessionQuery。
 */
export const name = 'dsh-qq-bridge';
// DSH 0.3: Agent creation moved from agentLoop.createAgent(ctx, options) to
// the ctx.agents registry (ctx.agents.create(options)). Keep agentLoop out of
// the hard dependencies; the bridge no longer calls it directly.
export const inject = ['agents', 'agentPresets', 'sessionQuery'];
export async function apply(ctx, options) {
    console.info('请到Web UI的设置中配置<QQ bridge>');
    const entry = DshQqBridgeConfig.parse(options);
    const runtime = createBridgeRuntime(ctx);
    const settings = await installQqBridgeSettings(ctx, entry, (next) => runtime.reconcile(next));
    if (settings === undefined)
        await runtime.reconcile(entry);
    return async () => {
        settings?.dispose();
        await runtime.dispose();
    };
}
export function createBridgeRuntime(ctx, startBridge = startQqBridge) {
    let stop;
    let activeKey = '';
    let revision = 0;
    let opChain = Promise.resolve();
    // 串行化 reconcile/dispose：先入队者先完成/清理；revision 在调用入口同步增加，让在途启动能立刻看到自己已过期。
    function enqueue(task) {
        const run = opChain.then(task, task);
        opChain = run.then(() => undefined, () => undefined);
        return run;
    }
    return {
        reconcile(cfg) {
            const myRevision = ++revision;
            const nextKey = JSON.stringify(cfg);
            return enqueue(async () => {
                if (myRevision !== revision)
                    return; // 入队前就已被更新的 reconcile/dispose 取代
                if (!isBridgeConfigured(cfg)) {
                    if (stop) {
                        const previous = stop;
                        stop = undefined;
                        activeKey = '';
                        await previous();
                    }
                    return;
                }
                if (stop && activeKey === nextKey)
                    return;
                if (stop) {
                    const previous = stop;
                    stop = undefined;
                    activeKey = '';
                    await previous();
                }
                if (myRevision !== revision)
                    return; // 等旧实例清理期间已被撤销，不再启动过期配置
                try {
                    const nextStop = await startBridge(ctx, cfg, { isStale: () => myRevision !== revision });
                    if (myRevision !== revision) {
                        await nextStop();
                        return;
                    }
                    stop = nextStop;
                    activeKey = nextKey;
                }
                catch (err) {
                    activeKey = '';
                    if (err && err.code === 'BRIDGE_START_STALE')
                        return; // 过期启动已在副作用前自行清理，不刷错误日志
console.warn('[dsh-qq-bridge] failed to start QQ bridge from saved settings (details suppressed)');
                }
            });
        },
        dispose() {
            revision += 1;
            return enqueue(async () => {
                if (!stop)
                    return;
                const previous = stop;
                stop = undefined;
                activeKey = '';
                await previous();
            });
        },
    };
}
function staleStartError() {
    const err = new Error('bridge start superseded');
    err.code = 'BRIDGE_START_STALE';
    return err;
}
async function startQqBridge(ctx, cfg, control = {}) {
    const isStale = () => typeof control.isStale === 'function' && control.isStale() === true;
    if (isStale())
        throw staleStartError();
    assertPlatformConfig(cfg);
    const externalEnabled = cfg.external?.enabled === true;
    // 唯一可能的早期异步：按需动态加载对外模块。加载后立刻检查是否已被撤销，此时尚未注册任何 handler/timer/监听。
    let externalModule = null;
    if (cfg.external?.enabled === true) {
        try { externalModule = await import('./external/external-bootstrap.mjs'); }
        catch { externalModule = null; }
        if (isStale())
            throw staleStartError();
    }
    const officialMode = cfg.platform === 'official';
    const adminTarget = officialMode ? cfg.official.adminOpenId : cfg.access.adminQq;
const gate = new AccessGate({
adminQq: cfg.access.adminQq,
adminId: adminTarget,
allowlist: officialMode ? cfg.official.allowlistOpenIds : cfg.access.allowlist,
commandPrefix: cfg.access.commandPrefix,
mode: cfg.access.mode,
allowGroups: externalEnabled && cfg.external?.allowGroups === true,
groupAllowlist: Array.isArray(cfg.external?.groupAllowlist) ? cfg.external.groupAllowlist : [],
});
    const client = createBridgeClient(cfg);
    // 常驻对外控制面：即使 external.enabled=false 也加载；总开关关闭时强制清空名单，主号仍可发「对外 …」查询/帮助/停止。
    let externalControl = null;
    let externalReasoning = null;
    try {
if (!officialMode && Number.isSafeInteger(cfg.access?.adminQq) && cfg.access.adminQq > 0 && Number.isSafeInteger(cfg.napcat?.loginQq) && cfg.napcat.loginQq > 0 && cfg.napcat.loginQq !== cfg.access.adminQq) {
externalControl = createExternalControlStore({ root: cfg.external?.workspaceRoot || './data/external', adminQq: cfg.access.adminQq, botLoginQq: cfg.napcat.loginQq, enabled: externalEnabled });
            externalReasoning = createReasoningSettings({ root: cfg.external?.workspaceRoot || './data/external', defaultEffort: cfg.external?.reasoningEffort });
            if (cfg.external?.reasoningEffort !== undefined) { try { externalReasoning.set(cfg.external.reasoningEffort); } catch { /* 保留默认 low，稍后桥/CLI 可再调 */ } }
        }
    }
    catch { externalControl = null; externalReasoning = null; }
    const notifyAgentReply = agentReplyNotificationsEnabled(cfg);
    const replyNotifier = notifyAgentReply
        ? createAgentReplyNotifier(ctx, client, adminTarget)
        : () => { };
    const outbound = async (scope, targetId, text, replyTarget) => {
        if (scope === 'private')
            await client.sendPrivate(targetId, text, replyTarget);
        else
            await client.sendGroup(targetId, text, replyTarget);
    };
const interactions = new QqInteractionBridge(outbound, cfg.access.commandPrefix, {
adminQq: cfg.access.adminQq,
adminId: adminTarget,
allowlist: officialMode ? cfg.official.allowlistOpenIds : cfg.access.allowlist,
});
    const unregisterInteractions = interactions.register(ctx);
    const webActivity = DshWebActivityGate.register(ctx);
    // 「正在回复/正在输入」：只在 NapCat/OneBot 私聊可用；官方 Bot 没这个动作。
    const typing = officialMode || typeof client?.setInputStatus !== 'function'
        ? undefined
        : async (scope, targetId, on) => {
            if (scope !== 'private') return false;
            return client.setInputStatus(targetId, on ? 1 : 2);
        };
    const router = new MessageRouter(gate, outbound, interactions,
        typeof client.getMsg === 'function' ? (messageId) => client.getMsg(messageId) : undefined,
        typing);
    const workspaceAttachment = createWorkspaceAttachment(ctx);
    const llmAccess = createDshLlmAccess(ctx);
    const commandsAccess = createDshCommandsAccess(ctx);
    const storageDomainAccess = createDshStorageDomainAccess(ctx);
    const customMemoryStore = new LazyCustomMemoryStore(storageDomainAccess.current);
    const executor = makeDshExecutor(ctx, cfg.agent, interactions, workspaceAttachment.attach, llmAccess.current, commandsAccess.current);
    // 对外同号双管线：enabled=false 时只保留上面的常驻控制面（不加载回复模型/闸门），旧路径零影响。
    let externalBridge = null;
    let externalStopping = false;
    const activeExternal = new Set();
    const isOwnerPrivateEvent = (evt) => !!evt && evt.post_type === 'message' && evt.message_type === 'private'
        && evt.user_id === cfg.access.adminQq
        && (!cfg.napcat.loginQq || evt.self_id === cfg.napcat.loginQq);
    if (externalEnabled) {
        try {
            if (!externalModule)
                throw new Error('external module unavailable');
            externalBridge = externalModule.createExternalBridge({ cfg, client, getLlm: () => llmAccess.current(), control: externalControl });
            console.info('[dsh-qq-bridge] external pipeline enabled (dedicated workspace; owner path unchanged)');
        }
        catch {
            // 动态加载/装配失败：不导入外部依赖，内联 fail-closed：仅精确大号私聊仍可走旧路，其余全挡。
            externalBridge = Object.freeze({
                failed: true,
                accept(evt) {
                    if (isOwnerPrivateEvent(evt))
                        return null;
                    return Promise.resolve(Object.freeze({ status: 'STOPPED', reason: 'external_bridge_failed_closed' }));
                },
            });
            console.warn('[dsh-qq-bridge] external pipeline bootstrap failed; non-owner messages are blocked (fail-closed)');
        }
    }
    const taskScheduler = new InMemoryTaskScheduler({
        executor,
        store: customMemoryStore,
        maxMessageLength: cfg.agent.maxMessageLength,
        send: async (target, text) => {
            await outbound(target.scope, target.targetId, text);
        },
    });
    const controlDispatcher = new QqControlDispatcher();
    controlDispatcher.register(createSetCwdControlHandler(executor));
    controlDispatcher.register(createNewSessionControlHandler(executor));
    controlDispatcher.register(createSetModelControlHandler(executor));
    controlDispatcher.register(createSetReasoningEffortControlHandler(executor));
    controlDispatcher.register(createSetPermissionControlHandler(executor));
    controlDispatcher.register(createSaveMemoControlHandler(customMemoryStore));
    controlDispatcher.register(createScheduleTaskControlHandler(taskScheduler));
    const unregisterBridgeControl = router.register(new BridgeControlHandler(executor, executor, executor, executor));
    let unregisterShell = () => { };
    if (cfg.shell.enabled) {
        unregisterShell = router.register(new ShellHandler(async (cmd) => ({ stdout: `(shell exec disabled) ${cmd}`, code: 1 })));
    }
    const unregisterAgent = router.register(new AgentRpcHandler(executor, {
        ownerQq: adminTarget,
        streamText: cfg.agent.streamText,
        streamReasoning: cfg.agent.streamReasoning,
        maxMessageLength: cfg.agent.maxMessageLength,
        ackMessage: cfg.agent.ackMessage,
        typingIndicator: cfg.agent.typingIndicator,
        timeoutMs: cfg.agent.timeoutMs,
        timeoutMessage: cfg.agent.timeoutMessage,
        qqReplyStyleSkill: cfg.agent.qqReplyStyleSkill,
        webActivityGate: webActivity.gate,
        sessionVersion: (sessionKey) => executor.getSessionVersion(sessionKey),
        reservedCommands: [
            DIR_COMMAND,
            HELP_COMMAND,
            NEW_SESSION_COMMAND,
            MODELS_COMMAND,
            MODEL_COMMAND,
            REASONING_EFFORT_COMMAND,
            PERMISSION_COMMAND,
            PERMISSIONS_COMMAND,
        ],
        controlDispatcher,
    }));
    // 连接健康检查失败不应拖垮整个 DSH Host 的插件挂载。
    // NapCat 模式保持静默并在后台自动重连；官方模式仍输出连接引导。
    // 依旧保持插件挂载(WS 端点在时才真正收发),避免瞬时断连导致整棵 tree 回滚。
    let recovery;
    let selfLogInput;
    let unsubMessages = () => { };
    const loginQq = cfg.napcat.loginQq || cfg.access.adminQq;
    recovery = officialMode ? undefined : new NapcatRecovery({
        qq: loginQq,
        enabled: cfg.napcat.autoRestart,
        logPath: cfg.selfLogInput.logPath?.trim() || `${homedir()}/Napcat/log/napcat_${loginQq}.log`,
        probe: async () => {
            if (!await probeNapcatLogin(cfg.napcat.wsUrl, cfg.napcat.token ?? '', loginQq)) {
                throw new Error('NapCat 未报告当前账号在线');
            }
        },
    });
    async function cleanup() {
        externalStopping = true;
        // 旧实例一旦进入 teardown 就永久关闭对外发送（含已进入模型的在途回合），不依赖 drain 是否超时或 client.disconnect 是否成功。
        try { externalBridge?.close?.(); } catch { }
        // 停机先摘掉所有会启动新工作的入口：不再收新消息，也不让大号事件在排空期间落入旧 router。
        try { unsubMessages(); } catch { }
        try { selfLogInput?.stop(); } catch { }
        try { recovery?.stop(); } catch { }
// 停机先停掉会主动产生新发送的定时源（任务调度器、Agent 回复通知器），再等待在途工作排空。
try { taskScheduler.dispose(); } catch { }
try { replyNotifier(); } catch { }
if (activeExternal.size > 0) {
            // 给在途对外回合有限时间自然收尾（发送均经闸门，不会重试）；超时后照旧断开 client。
            const drainMs = Number.isSafeInteger(cfg.external?.shutdownDrainMs) && cfg.external.shutdownDrainMs > 0 ? Math.min(cfg.external.shutdownDrainMs, 30000) : 8000;
let drainTimer = null;
try { await Promise.race([Promise.allSettled([...activeExternal]), new Promise((resolve) => { drainTimer = setTimeout(resolve, drainMs); drainTimer.unref?.(); })]); }
finally { if (drainTimer) clearTimeout(drainTimer); }
        }
        try { unregisterAgent(); } catch { }
        try { unregisterBridgeControl(); } catch { }
        try { unregisterShell(); } catch { }
        try { unregisterInteractions(); } catch { }
        try { webActivity.dispose(); } catch { }
        try { llmAccess.dispose(); } catch { }
        try { commandsAccess.dispose(); } catch { }
        try { storageDomainAccess.dispose(); } catch { }
        try { workspaceAttachment.dispose(); } catch { }
try { await customMemoryStore.close(); } catch { }
try { await executor.disposeAll(); } catch { }
        try { await client.disconnect(); } catch { }
    }
    // 这里仍可能有唯一一次异步（recovery.start）。若期间配置被撤销/更新，先清理已建资源再退出：
    // 此时尚未注册 onMessage、尚未 client.connect、尚未启动 taskScheduler 扫描与 selfLogInput，不会有外部消息进入过期实例。
    try {
        await recovery?.start();
        if (isStale())
            throw staleStartError();
        // 最终确认未过期后，才一次性注册消息监听、建立连接并启动后台扫描；任何一步失败都统一 cleanup 后抛出。
        const scanStarted = taskScheduler.startScanning();
        if (scanStarted && typeof scanStarted.then === 'function')
            await scanStarted; // 当前实现同步返回 void；若未来改为 Promise，拒绝也会进 catch 清理
        unsubMessages = client.onMessage((evt) => {
        recovery?.observeOnline();
        if (!officialMode && isNapcatSelfKeepAliveMessage(evt.raw_message))
            return;
        if (externalControl && !externalStopping) {
            // 常驻控制面优先拦截主号私聊的「对外 …」指令：无论 external.enabled 与否、也不依赖外部适配器是否装配成功。
            // enabled=false 时名单已被强制清空，开始/切换会被拒绝；enabled=true 时状态统计取当前外部桥的 stats。
            let controlHandled = null;
            try {
                controlHandled = acceptOwnerControl({ store: externalControl, evt, adminQq: cfg.access.adminQq, botLoginQq: loginQq, replyOwner: (text) => client.sendPrivate(cfg.access.adminQq, text), reasoning: externalReasoning, getStats: () => { try { const st = externalBridge?.status?.(); return st && st.stats ? st.stats : { handled: 0, stopped: 0 }; } catch { return { handled: 0, stopped: 0 }; } } });
            }
            catch { controlHandled = null; }
            if (controlHandled) {
                const tracked = Promise.resolve(controlHandled).catch(() => { }).finally(() => activeExternal.delete(tracked));
                activeExternal.add(tracked);
                return;
            }
        }
        if (externalEnabled) {
            if (externalStopping)
                return; // 停机/重载期间无条件丢弃所有新事件（即使 unsub 失败，也不启动对外回合或回落到旧 router）
            {
                let externalHandled = null;
                try {
                    externalHandled = externalBridge ? externalBridge.accept(evt) : null;
                }
                catch {
                    if (!isOwnerPrivateEvent(evt))
                        return;
                }
                if (externalHandled) {
                    const tracked = Promise.resolve(externalHandled).catch(() => { }).finally(() => activeExternal.delete(tracked));
                    activeExternal.add(tracked);
                    return;
                }
            }
        }
        if (!externalEnabled && !officialMode && !isOwnerPrivateEvent(evt)) {
            return; // 对外总开关关闭时，主号私聊以外的事件一律不再进入旧 router（旧 allowlist/open 不能绕过对外名单）
        }
        void router.route(evt);
        });
        client.connect().catch((err) => {
            if (officialMode)
console.warn('[dsh-qq-bridge] official QQ bot connect failed (details suppressed)');
        });
        if (!officialMode && cfg.selfLogInput.enabled) {
            const logPath = cfg.selfLogInput.logPath?.trim() || `${homedir()}/Napcat/log/napcat_${cfg.access.adminQq}.log`;
            selfLogInput = new NapcatSelfLogInput({
                logPath,
                selfQq: cfg.access.adminQq,
                commandPrefix: cfg.access.commandPrefix,
                pollIntervalMs: cfg.selfLogInput.pollIntervalMs,
                replayOnStart: cfg.selfLogInput.replayOnStart,
            });
            await selfLogInput.start((evt) => {
                if (isNapcatSelfKeepAliveMessage(evt.raw_message))
                    return;
                recovery?.observeOnline();
                if (externalEnabled) {
                    // 实验性 self-log 输入只来自已登录账号自身；开启对外时非大号消息也不得落到旧 router。
                    if (!isOwnerPrivateEvent(evt))
                        return;
                }
                void router.route(evt);
            });
        }
    }
    catch (err) {
        await cleanup();
        throw err;
    }
    return cleanup;
}
export default { name, inject, apply };
/** 判断是否启用 agent 完成后的管理员主动提醒。 */
export function agentReplyNotificationsEnabled(cfg) {
    return cfg.notifications.agentReply.enabled ?? cfg.platform !== 'official';
}
function makeDshExecutor(ctx, agentCfg, interactions, attachWorkspace, llm, commands) {
    const handles = wireDsh(ctx, agentCfg, interactions, attachWorkspace);
    const modelOptions = {
        defaultCwd: agentCfg?.cwd ? resolveUserPath(agentCfg.cwd) : undefined,
        defaultProvider: agentCfg?.provider,
        defaultModel: agentCfg?.model,
        models: agentCfg?.models,
        resolveModelSelection: createModelSelectionResolver(llm),
        listModels: createModelLister(llm),
        executeCommand: createDshCommandExecutor(commands),
    };
    if (handles)
        return new DshAgentExecutor(handles, modelOptions);
    // 无 DSH 服务时占位,便于纯 CLI / 测试
    const fallback = {
        async getOrCreate() {
            return { followup() { }, async whenIdle() { }, async dispose() { } };
        },
        async deliver() { },
        async readSurface() {
            return [];
        },
    };
    return new DshAgentExecutor(fallback, modelOptions);
}
/** 把真实 DSH 服务包装成 executor 所需的句柄。 */
function wireDsh(ctx, agentCfg, interactions, attachWorkspace) {
    // DSH 0.3 migration (v0.2.3-alpha.4 agent-creation-registry): agents.create
    // replaces agentLoop.createAgent and binds ownership to the calling ctx.
    const agents = ctx.agents;
    if (!agents || typeof agents.create !== 'function')
        return undefined;
    const query = ctx.sessionQuery;
    return {
        async getOrCreate(options) {
            void options.sessionKey;
            if (ctx.agentPresets && agentCfg?.preset) {
console.info(`[dsh-qq-bridge] mounting agent preset "${agentCfg.preset}"`);
            }
            else if (agentCfg?.preset) {
                console.warn(`[dsh-qq-bridge] agent preset "${agentCfg.preset}" requested but agentPresets service is unavailable`);
            }
            const cwd = options.cwd ?? workdir();
            const handle = await agents.create({
                sessionId: options.sessionId,
                // agent 的 model 路由必须显式给出,否则 prompt 组装时 `{{model}}` 无值。
                agentOptions: {
                    provider: options.modelSelection.current.provider,
                    model: options.modelSelection.current.model,
                    ...(options.modelSelection.current.reasoningEffort === undefined
                        ? {}
                        : { reasoningEffort: options.modelSelection.current.reasoningEffort }),
                },
                meta: { cwd, ...(agentCfg?.preset ? { agentPreset: agentCfg.preset } : {}) },
                ...(ctx.agentPresets && agentCfg?.preset
                    ? {
                        setup: async (agentCtx) => {
                            installBridgeModelSelection(agentCtx, options.modelSelection);
                            await ctx.agentPresets.mount(agentCtx, agentCfg.preset);
                        },
                    }
                    : { setup: (agentCtx) => void installBridgeModelSelection(agentCtx, options.modelSelection) }),
            });
            await attachWorkspace?.(options.sessionId, cwd);
            interactions?.bindAgent(options.sessionKey, handle.agent);
            // 捕获 live session 对象:用于 session/event 过滤(流式分段)。
            const session = handle.agent.session;
            return {
                followup(message) {
                    handle.agent.followup(message);
                },
                async whenIdle() {
                    await handle.agent.whenIdle();
                },
                async readSurface() {
                    // DSH 0.3 Session 没有 `.events`；完整原始日志用 snapshotEvents()
                    // （旧 `.events` 取不到会退回 query.readSurface，而后者只含 user/assistant 等
                    //  surface 消息，没有 turn/start、turn/end，会让回合归属和失败判断失效）。
                    const liveSession = handle.agent.session;
                    if (typeof liveSession?.snapshotEvents === 'function') {
                        try {
                            const snapshot = liveSession.snapshotEvents();
                            if (Array.isArray(snapshot))
                                return snapshot;
                        }
                        catch { /* fall back to exposed fields below */ }
                    }
                    const events = liveSession?.data?.events ?? liveSession?.events;
                    return Array.isArray(events) ? events : [];
                },
                async dispose() {
                    await handle.dispose();
                },
                _session: session,
                _commandAgent: handle.agent,
            };
        },
        async deliver(agent, prompt, onChunk) {
            // DSH 要求 user message 是「identified」的:必须带 id、role、source.kind。
            // 缺失 id 或 source 用 type 而非 kind,会在 session 校验时抛 「lacks an identified message」。
            const msg = {
                id: randomUUID(),
                role: 'user',
                content: [{ type: 'text', text: prompt }],
                source: { kind: 'user' },
            };
            // 流式分段:订阅该会话的 session/event,按「句子边界 + 最大长度」聚合后回发。
            // 注意:text-delta 是逐 token 到达,若按时间窗批量会在 QQ 刷出单个词;
            // 改为累积到完整句子/段落再回发,兼顾及时性与可读性。
            let unsubscribe;
            const textBuf = [];
            const reasoningBuf = [];
            const sessionId = agent._session?.id;
            const MIN_FLUSH = 8; // 最少多少字符才值得单独发一条
            const MAX_FLUSH = 200; // 无标点时最多攒多少字符强制发
            const sentenceBoundary = /[。！？!?；;\n]$/;
            const flushText = () => {
                if (textBuf.length === 0)
                    return;
                const text = textBuf.splice(0).join('');
                if (text && onChunk)
                    onChunk(text, 'text');
            };
            const flushReasoning = () => {
                if (reasoningBuf.length === 0)
                    return;
                const text = reasoningBuf.splice(0).join('');
                if (text && onChunk)
                    onChunk(text, 'reasoning');
            };
            if (onChunk && ctx.on) {
                unsubscribe = ctx.on('session/event', (subject, evt) => {
                    if (sessionId === undefined || subject?.id !== sessionId)
                        return;
                    const chunk = evt.data?.chunk;
                    if (!chunk)
                        return;
                    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
                        textBuf.push(chunk.text);
                        const joined = textBuf.join('');
                        // 句子边界或超长时回发一条完整段落
                        if ((joined.length >= MIN_FLUSH && sentenceBoundary.test(joined)) || joined.length >= MAX_FLUSH) {
                            flushText();
                        }
                    }
                    else if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') {
                        reasoningBuf.push(chunk.text);
                        const joined = reasoningBuf.join('');
                        if ((joined.length >= MIN_FLUSH && sentenceBoundary.test(joined)) || joined.length >= MAX_FLUSH) {
                            flushReasoning();
                        }
                    }
                });
            }
            agent.followup(msg);
            try {
                await agent.whenIdle();
            }
            catch (err) {
                flushReasoning();
                flushText(); // 先把已收集的分段发出去,再抛错
                unsubscribe?.();
                throw err;
            }
            flushReasoning();
            flushText(); // 收尾冲刷剩余内容
            unsubscribe?.();
            // Let the executor bind this delivery to its own DSH turn even if
            // the user concurrently drives the same session from the GUI.
            return msg.id;
        },
        async readSurface(sessionId) {
            if (!query)
                return [];
            const snap = await query.readSurface(sessionId);
            return snap.events;
        },
    };
}
function createModelSelectionResolver(llm) {
    return async (selection) => {
        const runtime = llm?.();
        if (!runtime?.resolveCallConfig)
            return selection;
        const resolved = await runtime.resolveCallConfig(selection);
        return {
            provider: resolved.provider,
            model: resolved.model,
            ...(resolved.reasoningEffort === undefined ? {} : { reasoningEffort: resolved.reasoningEffort }),
        };
    };
}
function createModelLister(llm) {
    return async (provider) => {
        const runtime = llm?.();
        if (!runtime?.listModels)
            return [];
        const models = await runtime.listModels(provider).catch(() => []);
        return await Promise.all(models.map(async (model) => {
            const base = {
                provider: model.provider ?? provider,
                id: model.id,
                name: model.name,
            };
            if (!runtime.resolveModelInfo)
                return base;
            try {
                const resolved = await runtime.resolveModelInfo(provider, model.id);
                const reasoning = resolved.reasoning;
                if (!reasoning)
                    return base;
                return {
                    ...base,
                    reasoningEfforts: reasoning.efforts.map(effort => effort.id),
                    ...(reasoning.defaultEffort === undefined ? {} : { defaultReasoningEffort: reasoning.defaultEffort }),
                };
            }
            catch {
                return base;
            }
        }));
    };
}
function createDshCommandExecutor(commands) {
    return async (agent, line) => {
        const runtime = commands?.();
        if (!runtime?.execute)
            return undefined;
        const execution = await runtime.execute(agent, line, [], new AbortController().signal);
        const result = execution?.result;
        if (!result)
            return undefined;
const text = result.text?.trim();
// 命令原始输出可能含本机路径、凭据或底层异常：只允许简短、无敏感特征的结果进入聊天回复，否则回固定文案。
const sensitiveOutput = (s) => s.length > 300 || /[A-Za-z]:[\\/]|\/(?:home|Users|tmp|var|etc)\/|sk-|Bearer\s|https?:\/\/|token|password|secret/i.test(s);
if (result.kind === 'error')
return '权限命令执行失败（详细诊断已隐藏）。';
if (text && !sensitiveOutput(text))
return `权限命令执行成功: ${text}`;
if (text)
return '权限命令执行成功（详细输出已隐藏）。';
        return '权限命令执行成功。';
    };
}
function createDshLlmAccess(ctx) {
    let llm;
    const disposers = [];
    if (ctx.inject) {
        const fiber = ctx.inject(['llm'], (childCtx) => {
            const scoped = childCtx;
            const current = scoped.llm;
            llm = current;
            scoped.effect?.(() => () => {
                if (llm === current)
                    llm = undefined;
            }, 'dsh-qq-bridge.llm');
        }, 'dsh-qq-bridge.llm');
        if (fiber && typeof fiber === 'object' && typeof fiber.dispose === 'function') {
            disposers.push(() => fiber.dispose());
        }
    }
    else {
        llm = ctx.llm;
    }
    return {
        current() {
            return llm;
        },
        dispose() {
            llm = undefined;
            for (const dispose of disposers.splice(0))
                dispose();
        },
    };
}
function createDshCommandsAccess(ctx) {
    let commands;
    const disposers = [];
    if (ctx.inject) {
        const fiber = ctx.inject(['commands'], (childCtx) => {
            const scoped = childCtx;
            const current = scoped.commands;
            commands = current;
            scoped.effect?.(() => () => {
                if (commands === current)
                    commands = undefined;
            }, 'dsh-qq-bridge.commands');
        }, 'dsh-qq-bridge.commands');
        if (fiber && typeof fiber === 'object' && typeof fiber.dispose === 'function') {
            disposers.push(() => fiber.dispose());
        }
    }
    else {
        commands = ctx.commands;
    }
    return {
        current() {
            return commands;
        },
        dispose() {
            commands = undefined;
            for (const dispose of disposers.splice(0))
                dispose();
        },
    };
}
function createDshStorageDomainAccess(ctx) {
    let storageDomain;
    const disposers = [];
    if (ctx.inject) {
        const fiber = ctx.inject(['storageDomain'], (childCtx) => {
            const scoped = childCtx;
            const current = scoped.storageDomain;
            storageDomain = current;
            scoped.effect?.(() => () => {
                if (storageDomain === current)
                    storageDomain = undefined;
            }, 'dsh-qq-bridge.storageDomain');
        }, 'dsh-qq-bridge.storageDomain');
        if (fiber && typeof fiber === 'object' && typeof fiber.dispose === 'function') {
            disposers.push(() => fiber.dispose());
        }
    }
    else {
        storageDomain = ctx.storageDomain;
    }
    return {
        current() {
            return storageDomain;
        },
        dispose() {
            storageDomain = undefined;
            for (const dispose of disposers.splice(0))
                dispose();
        },
    };
}
function createWorkspaceAttachment(ctx) {
    let registry;
    const disposers = [];
    if (ctx.inject) {
        const fiber = ctx.inject(['workspaceRegistry'], (childCtx) => {
            const scoped = childCtx;
            const current = scoped.workspaceRegistry;
            registry = current;
            scoped.effect?.(() => () => {
                if (registry === current)
                    registry = undefined;
            }, 'dsh-qq-bridge.workspaceRegistry');
        }, 'dsh-qq-bridge.workspaceRegistry');
        if (fiber && typeof fiber === 'object' && typeof fiber.dispose === 'function') {
            disposers.push(() => fiber.dispose());
        }
    }
    else {
        registry = ctx.workspaceRegistry;
    }
    return {
        async attach(sessionId, cwd) {
            const active = registry;
            if (!active)
                return;
            await attachSessionToWorkspace(active, sessionId, cwd);
        },
        dispose() {
            for (const dispose of disposers.splice(0))
                dispose();
            registry = undefined;
        },
    };
}
export async function attachSessionToWorkspace(registry, sessionId, cwd) {
    try {
        const workspace = await registry.create(cwd);
        await workspace.attachSession(sessionId);
    }
    catch (err) {
console.warn('[dsh-qq-bridge] failed to attach session to workspace (details suppressed)');
    }
}
function workdir() {
    try {
        return process.cwd();
    }
    catch {
        return '.';
    }
}
function createBridgeClient(cfg) {
    if (cfg.platform === 'official') {
        return new TencentOfficialBotClient({
            appId: cfg.official.appId,
            appSecret: cfg.official.appSecret,
            sandbox: cfg.official.sandbox,
        });
    }
    const transport = new WsTransport(cfg.napcat.wsUrl, cfg.napcat.token);
    return new OnebotClient(transport);
}
function assertPlatformConfig(cfg) {
    if (cfg.platform !== 'official')
        return;
    if (!cfg.official.appId.trim())
        throw new Error('dsh-qq-bridge: official.appId is required when platform=official');
    if (!cfg.official.appSecret.trim())
        throw new Error('dsh-qq-bridge: official.appSecret is required when platform=official');
    if (cfg.access.mode === 'whitelist' && !cfg.official.adminOpenId.trim()) {
        throw new Error('dsh-qq-bridge: official.adminOpenId is required in whitelist mode');
    }
}
function isBridgeConfigured(cfg) {
    if (!cfg.enabled)
        return false;
    if (cfg.platform === 'official') {
        if (!cfg.official.appId.trim())
            return false;
        if (!cfg.official.appSecret.trim())
            return false;
        return cfg.access.mode !== 'whitelist' || cfg.official.adminOpenId.trim() !== '';
    }
    return cfg.access.adminQq > 0;
}
export function createAgentReplyNotifier(ctx, client, adminTarget) {
    if (!ctx.on || adminTarget === '' || adminTarget === 0)
        return () => { };
    const sent = new Set();
    return ctx.on('session/event', (session, event) => {
        if (!isCompletedTurnEnd(event))
            return;
        if (session.header?.origin === 'subagent')
            return;
        const sessionId = String(session.id ?? '');
        if (isQqAgentSessionId(sessionId))
            return;
        const key = `${sessionId}:${event.data.turn}`;
        if (sent.has(key))
            return;
        const title = findSessionTitle(session.events ?? []);
sendAgentReplyNotification(client, adminTarget, sent, key, `所有者，您收到一条Agent回复，来自[${title}]`);
    });
}
/** 监听 DSH 会话完成事件,向管理员 QQ 发送一条轻量提醒。 */
export function registerAgentReplyNotifier(ctx, client, adminTarget) {
    return createAgentReplyNotifier(ctx, client, adminTarget);
}
function sendAgentReplyNotification(client, adminTarget, sent, key, message) {
    if (sent.has(key))
        return;
    sent.add(key);
    void client.sendPrivate(adminTarget, message).catch((err) => {
console.warn('[dsh-qq-bridge] agent reply notification failed (details suppressed)');
    });
}
function isQqAgentSessionId(sessionId) {
    return sessionId.startsWith('qq-');
}
function isCompletedTurnEnd(event) {
    const evt = event;
    return evt?.type === 'turn/end'
        && typeof evt.data?.turn === 'number'
        && evt.data.reason?.kind === 'completed';
}
export function findSessionTitle(events) {
    for (let i = events.length - 1; i >= 0; i--) {
        const event = events[i];
        if (event?.type === 'session/title' && typeof event.data?.title === 'string')
            return event.data.title;
    }
    return '';
}
/** 构建官方机器人连接失败时的引导文案。 */
export function buildOfficialConnectGuidance(cfg, err) {
return [
`[dsh-qq-bridge] 无法连接腾讯官方 QQ 机器人 WebSocket（详细诊断已隐藏）。`,
        ``,
        `请检查:`,
        `1. QQ 开放平台机器人 AppID/AppSecret 是否正确。`,
        `2. 机器人是否已加入沙箱成员,或已上线到当前会话场景。`,
        `3. 当前服务器出口 IP 是否满足开放平台白名单要求。`,
        `4. whitelist 模式下 official.adminOpenId 是否来自该机器人收到的真实消息事件。`,
    ].join('\n');
}
/** 构建连接失败时的引导文案,指向「给 Agent 的 NapCat 安装向导」。 */
export function buildConnectGuidance(cfg, err) {
return [
`[dsh-qq-bridge] 无法连接本机 onebot WS 端点（详细诊断已隐藏）。`,
        ``,
        `请按以下步骤让 QQ 接入(NapCat 是一侧部署,插件只负责连接):`,
        `1. 阅读给 Agent 的安装向导:${cfg.napcat.guideDoc ?? 'docs/agent-napcat-guide.md'}`,
        `2. 若尚未安装 NapCat,引导用户在官方 GitHub (NapNeko/NapCatQQ) 下载并扫码登录专属小号。`,
`3. 启用正向 WebSocket,核对端口与 wsUrl 配置一致（仅本机回环或 wss）。`,
        `4. 连接成功后,从主号向机器人小号发送「${formatCommandExample(cfg.access.commandPrefix, 'ping')}」验证双向通信。`,
    ].join('\n');
}
function formatCommandExample(commandPrefix, payload) {
    const prefix = commandPrefix.trim();
    return prefix ? `${prefix} ${payload}` : payload;
}
