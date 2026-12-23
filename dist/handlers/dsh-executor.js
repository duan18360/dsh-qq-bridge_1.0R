import { resolveConfiguredModels, } from './model-control.js';
import { randomBytes } from 'node:crypto';
/**
 * 提取 session surface 中最后一条 assistant 消息的纯文本。
 *
 * 兼容两种事件形状:
 * - **DSH 真实形状**: `{ type, seq, data: { message: { content: [...] } }, ... }`
 *   (assistant 消息体挂在 `data.message.content`)。
 * - 简易形状(用于本地测试): `{ type: 'assistant/message', content: [...] }`。
 */
export function extractLastAssistantText(events) {
    for (let i = events.length - 1; i >= 0; i--) {
        const evt = events[i];
        if (!evt || evt.type !== 'assistant/message')
            continue;
        const blocks = evt.data?.message?.content ?? evt.content;
        if (!Array.isArray(blocks))
            continue;
        const text = blocks
            .filter((b) => {
            const blk = b;
            return !!blk && blk.type === 'text' && typeof blk.text === 'string';
        })
            .map((b) => b.text)
            .join('\n');
        if (text)
            return text;
    }
    return null;
}
/**
 * DSH 工具调用没有被运行时识别时,模型可能把 DSML 协议文本当普通 text 输出。
 * 这类内容不是有效回复,也不应透传给 QQ 用户。
 */
export function isUnexecutedDsmlToolCall(text) {
    return text.includes('<｜｜DSML｜｜tool_calls>')
        || text.includes('<||DSML||tool_calls>')
        || /<tool_calls>\s*(?:<tool_calls>\s*)?<invoke\s+name=/i.test(text);
}
/** 本轮没有正常完成时抛出；agent.js 据此只回一句人话，不把旧回复或内部报错原文发给 QQ。 */
export class BridgeTurnError extends Error {
    constructor(rawMessage, userMessage = '我这边刚卡了一下，这轮没接上。你再说一遍，我重新听。') {
        super(rawMessage);
        this.name = 'BridgeTurnError';
        this.userMessage = userMessage;
    }
}
/**
 * Pick only the DSH turn that actually claimed the message we delivered.
 * 不按「插入后第一个 turn/start」猜：别的调用者可能同时驱动同一个 Agent，
 * 在插入之后先启动的 turn 未必接纳了我们的消息（r4 缺陷3）。
 * 运行时把被接纳的消息作为 `user/message` 写进所属 turn（data 就是原 message，带 id），
 * 所以用这条事件落在哪个 turn 区间来认领；找不到就返回 null（宁可报错，不拿别人的回复）。
 */
function selectDeliveredTurn(events, messageId) {
    const ownerTurnAt = (evt) => evt?.type === 'user/message'
        && (evt.data?.id === messageId || evt.data?.message?.id === messageId);
    let currentTurn;
    let ownerTurn;
    for (let i = 0; i < events.length; i++) {
        const evt = events[i];
        if (evt?.type === 'turn/start' && typeof evt.data?.turn === 'number') {
            currentTurn = evt.data.turn;
            continue;
        }
        if (evt?.type === 'turn/end' && evt.data?.turn === currentTurn) {
            currentTurn = undefined;
            continue;
        }
        if (ownerTurnAt(evt)) {
            if (typeof currentTurn === 'number')
                ownerTurn = currentTurn;
            break;
        }
    }
    if (ownerTurn === undefined)
        return null;
    let start = -1;
    for (let i = 0; i < events.length; i++) {
        if (events[i]?.type === 'turn/start' && events[i].data?.turn === ownerTurn) {
            start = i;
            break;
        }
    }
    if (start < 0)
        return null;
    let end = events.length;
    for (let i = start + 1; i < events.length; i++) {
        if (events[i]?.type === 'turn/end' && events[i].data?.turn === ownerTurn) {
            end = i + 1;
            break;
        }
    }
    return events.slice(start, end);
}
/**
 * A 内置 handler 的 DSH 实现 —— 多轮上下文版本。
 *
 * - 每个 QQ sessionKey 持有一个常驻 live agent:首次创建、之后复用 → 保留多轮上下文。
 * - 同一 sessionKey 的并发消息串行排队,避免并发驱动同一会话。
 * - disposeAll() 在插件 teardown 时释放全部 live agent。
 * - disposeSession() 可主动丢弃某个会话(如错误恢复、会话上限)。
 */
export class DshAgentExecutor {
    dsh;
    opts;
    agents = new Map();
    sessions = new Map(); // sessionKey -> sessionId
    sessionCwds = new Map();
    sessionVersions = new Map();
    sessionSelections = new Map();
    selectionRefs = new Map();
    queues = new Map();
    /**
     * 本 executor 实例(即一次插件挂载/一次 host boot)唯一的后缀。
     * 避免跨 host 重启复用固定 sessionId 时,与磁盘上残留的旧会话发生 id collision。
     * 同一 boot 内多轮上下文仍通过 sessionKey→sessionId 映射保持。
     */
    bootSuffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    constructor(dsh, opts = {}) {
        this.dsh = dsh;
        this.opts = opts;
    }
    async run(sessionKey, payload, onChunk) {
        return await this.enqueue(sessionKey, () => this.runNow(sessionKey, payload, onChunk));
    }
    async runNow(sessionKey, payload, onChunk) {
        const { agent, sessionId } = await this.getOrCreateSessionAgent(sessionKey);
        // DSH 0.3 的 whenIdle() 在 turn/end=error 时也会正常 resolve。
        // 所以必须自己核对「这一轮」新增的事件：失败轮没有新的 assistant/message，
        // 旧实现会从整个 session 里捞出上一轮的答复，再把它当成这一轮结果重发一遍。
        const baseline = await this.readEvents(agent, sessionId);
        const baselineLength = baseline.length;
        let baselineSeq;
        for (const evt of baseline) {
            const seq = evt?.seq;
            if (typeof seq === 'number' && Number.isFinite(seq) && (baselineSeq === undefined || seq > baselineSeq))
                baselineSeq = seq;
        }
        const deliveredMessageId = await this.dsh.deliver(agent, payload, onChunk);
        const events = await this.readEvents(agent, sessionId);
        // DSH durable events all carry a monotonic numeric seq. Only use seq when
        // every event in the array has one; otherwise preserve the append-order fallback
        // rather than silently dropping records without a sequence number.
        let turnEvents = baselineSeq !== undefined
            && baseline.length > 0
            && baseline.every((evt) => typeof evt?.seq === 'number' && Number.isFinite(evt.seq))
            && events.length > 0
            && events.every((evt) => typeof evt?.seq === 'number' && Number.isFinite(evt.seq))
            ? events.filter((evt) => evt.seq > baselineSeq).sort((a, b) => a.seq - b.seq)
            : (events.length >= baselineLength ? events.slice(baselineLength) : []);
        if (typeof deliveredMessageId === 'string') {
            const ownTurn = selectDeliveredTurn(turnEvents, deliveredMessageId);
            if (ownTurn === null)
                throw new BridgeTurnError('could not associate the delivered message with one completed turn');
            turnEvents = ownTurn;
        }
        let lastTurnEnd;
        for (let i = turnEvents.length - 1; i >= 0; i--) {
            if (turnEvents[i]?.type === 'turn/end') {
                lastTurnEnd = turnEvents[i];
                break;
            }
        }
        const reason = lastTurnEnd?.data?.reason;
        if (!lastTurnEnd)
            throw new BridgeTurnError('turn finished without a turn/end event');
        if (reason?.kind === 'error') {
            const raw = reason.error?.message ?? reason.error?.code ?? 'unknown turn error';
            throw new BridgeTurnError(String(raw));
        }
        if (reason?.kind !== 'completed' && reason?.kind !== 'max-tokens')
            throw new BridgeTurnError(`turn ended: ${reason?.kind ?? 'unknown'}`);
        const text = extractLastAssistantText(turnEvents);
        if (text !== null && isUnexecutedDsmlToolCall(text)) {
            return [
                'agent 生成了一个未被 DSH 执行的工具调用,已拦截原始协议文本。',
                '这通常是当前模型/工具调用模式不匹配导致的。请换用支持 native tool calling 的模型,或调整 DSH_TOOLS_MODE 后重试。',
            ].join('\n');
        }
        return text ?? '(agent produced no text)';
    }
    async runPermissionCommand(sessionKey, preset) {
        return await this.enqueue(sessionKey, async () => {
            if (!this.opts.executeCommand)
                return '当前 host 不支持权限切换。';
            const { agent } = await this.getOrCreateSessionAgent(sessionKey);
            const line = preset?.trim() ? `/permission ${preset.trim()}` : '/permission';
            const text = await this.opts.executeCommand(agent._commandAgent ?? agent, line);
            if (text === undefined || text === null) return '当前 host 不支持权限切换。';
            const out = String(text).trim();
            if (!out) return '当前 host 不支持权限切换。';
            // 权限命令原始输出可能含本机路径/凭据/异常：过长的或带敏感特征的输出统一替换为固定文案。
            if (out.length > 300 || /[A-Za-z]:[\\/]|\/(?:home|Users|tmp|var|etc)\/|sk-|Bearer\s|https?:\/\/|token|password|secret/i.test(out)) return '权限命令已执行（详细输出已隐藏）。';
            return out;
        });
    }
    /** 优先读 live agent 的实时会话日志,缺省则退回持久化 surface。 */
    async readEvents(agent, sessionId) {
        if (typeof agent.readSurface === 'function') {
            const live = await agent.readSurface();
            if (live && live.length)
                return live;
        }
        return this.dsh.readSurface(sessionId);
    }
    /** 主动丢弃某个会话的 live agent。 */
    async disposeSession(sessionKey) {
        const agent = this.agents.get(sessionKey);
        const sessionIdAtStart = this.sessions.get(sessionKey);
        const queueAtStart = this.queues.get(sessionKey);
        if (agent) {
            // GUI may have changed model/effort on the live Agent without going
            // through the bridge. Snapshot that selection before disposing so
            // the next Agent created for this chat keeps the user's real choice.
            try {
                const liveSelection = this.getModelSelection(sessionKey);
                if (liveSelection?.provider && liveSelection?.model)
                    this.setSelection(sessionKey, liveSelection);
            }
            catch { /* disposal must still proceed */ }
            this.agents.delete(sessionKey);
        }
        try {
            if (agent)
                await agent.dispose();
        }
        finally {
            // A slow/async dispose must not delete state installed by a newer
            // generation of the same session while it was awaiting disposal.
            const superseded = this.agents.has(sessionKey)
                || this.sessions.get(sessionKey) !== sessionIdAtStart
                || this.queues.get(sessionKey) !== queueAtStart;
            if (!superseded) {
                this.sessions.delete(sessionKey);
                this.queues.delete(sessionKey);
            }
        }
    }
    async startNewSession(sessionKey) {
        this.sessionVersions.set(sessionKey, this.getSessionVersion(sessionKey) + 1);
        await this.disposeSession(sessionKey);
    }
    /**
     * 超时后的重置：先同步把旧队列链、旧会话映射、旧 agent 摘掉，再慢慢 dispose。
     * 超时只是桥不等了，底层旧回合仍可能挂在旧 Promise 链上；若新消息还接在
 * 旧 chains 后面，就会被它堵到旧回合真正结束（用户反馈过回复特别慢）。
     * 版本号同时 +1，保证新消息拿到新的 sessionId，不会撞上还在收尾的旧会话。
     */
    async resetSession(sessionKey) {
        this.sessionVersions.set(sessionKey, this.getSessionVersion(sessionKey) + 1);
        // 以下三步必须在第一个 await 之前完成：之后来的消息直接开新链，不再排旧队。
        this.queues.delete(sessionKey);
        this.sessions.delete(sessionKey);
        await this.disposeSession(sessionKey);
    }
    getSessionVersion(sessionKey) {
        return this.sessionVersions.get(sessionKey) ?? 0;
    }
    getModelSelection(sessionKey) {
        // The Session log is the source of truth once an Agent is live: its
        // reasoning effort can also be changed from the DSH GUI. Mirror that
        // back into the bridge's selection so /model and /reasoningEff see
        // the real current route.
        const live = this.liveModel(sessionKey);
        if (live && typeof live.current === 'function') {
            try {
                const current = live.current();
                if (current?.provider && current?.model) {
                    const selection = {
                        provider: current.provider,
                        model: current.model,
                        ...(current.reasoningEffort === undefined ? {} : { reasoningEffort: current.reasoningEffort }),
                    };
                    this.setSelection(sessionKey, selection);
                    return selection;
                }
            }
            catch { /* fall back to the bridge-side selection */ }
        }
        return this.selectionRef(sessionKey).current;
    }
    liveModel(sessionKey) {
        const agent = this.agents.get(sessionKey);
        return agent?._commandAgent?.model ?? agent?.model;
    }
    /** DSH 0.3.0-rc.4 requires model/effort changes via agent.model.select() before step preparation. */
    async syncSelectionToAgent(sessionKey, selected) {
        const live = this.liveModel(sessionKey);
        if (!live)
            return; // no live Agent yet: the saved selection is applied at creation
        if (typeof live.select !== 'function')
            throw new Error('当前运行时 Agent 不支持切换模型或推理等级');
        await live.select({
            provider: selected.provider,
            model: selected.model,
            ...(selected.reasoningEffort === undefined ? {} : { reasoningEffort: selected.reasoningEffort }),
        });
        if (typeof live.current === 'function') {
            const actual = live.current();
            if (actual?.provider && actual?.model
                && (actual.provider !== selected.provider
                    || actual.model !== selected.model
                    || actual.reasoningEffort !== selected.reasoningEffort))
                throw new Error('模型或推理等级没有被运行时接受');
        }
    }
    async selectModel(sessionKey, model) {
        return await this.enqueue(sessionKey, async () => {
            if (typeof model !== 'string' || model.trim() === '')
                throw new Error('缺少模型名');
            const requestedModel = model.trim();
            const current = this.getModelSelection(sessionKey);
            const requested = {
                provider: current.provider,
                model: requestedModel,
            };
            // Validate the target route through the host resolver, but do NOT pin
            // its materialized adapter-default effort as an explicit selection:
            // switching models without specifying an effort must keep following
            // the adapter default.
            const resolved = await this.resolveSelection(requested);
            const selected = {
                provider: resolved?.provider ?? requested.provider,
                model: resolved?.model ?? requestedModel,
            };
            try {
                await this.syncSelectionToAgent(sessionKey, selected);
            }
            catch (error) {
                // live.select can persist before rejecting, or an external GUI can win
                // the race during verification. Never keep a stale bridge-side mirror.
                this.getModelSelection(sessionKey);
                throw error;
            }
            this.setSelection(sessionKey, selected);
            return selected;
        });
    }
    async selectReasoningEffort(sessionKey, effort) {
        return await this.enqueue(sessionKey, async () => {
            if (typeof effort !== 'string' || effort.trim() === '')
                throw new Error('缺少推理等级');
            const requestedEffort = effort.trim();
            const current = this.getModelSelection(sessionKey);
            const resolved = await this.resolveSelection({
                provider: current.provider,
                model: current.model,
                reasoningEffort: requestedEffort,
            });
            const selected = {
                provider: resolved?.provider ?? current.provider,
                model: resolved?.model ?? current.model,
                reasoningEffort: resolved?.reasoningEffort ?? requestedEffort,
            };
            try {
                await this.syncSelectionToAgent(sessionKey, selected);
            }
            catch (error) {
                this.getModelSelection(sessionKey);
                throw error;
            }
            this.setSelection(sessionKey, selected);
            return selected;
        });
    }
    async listModels(sessionKey) {
        const provider = this.getModelSelection(sessionKey).provider;
        if (this.opts.listModels) {
            const models = await this.opts.listModels(provider);
            if (models.length > 0)
                return models;
        }
        return resolveConfiguredModels(this.opts.defaultModel ?? 'deepseek-v4-flash', this.opts.models)
            .map(id => ({ provider, id, name: id }));
    }
    /** 切换某个 QQ 来源的工作目录;下一轮会创建新的 DSH session。 */
    async setCwd(sessionKey, cwd) {
        this.sessionCwds.set(sessionKey, cwd);
        await this.startNewSession(sessionKey);
    }
    /** 当前 QQ 来源的工作目录;未切换时返回配置默认目录或 host cwd。 */
    getCwd(sessionKey) {
        return this.sessionCwds.get(sessionKey) ?? this.opts.defaultCwd ?? process.cwd();
    }
    /** 释放全部 live agent(插件 teardown 时调用)。 */
    async disposeAll() {
        const agents = [...this.agents.values()];
        this.agents.clear();
        this.sessions.clear();
        this.sessionCwds.clear();
        this.sessionVersions.clear();
        this.sessionSelections.clear();
        this.selectionRefs.clear();
        this.queues.clear();
        await Promise.all(agents.map((a) => a.dispose()));
    }
    get liveSessionCount() {
        return this.agents.size;
    }
    async enqueue(sessionKey, task) {
        const prev = this.queues.get(sessionKey) ?? Promise.resolve();
        const next = prev.then(task);
        // 吞掉队列尾部错误,避免串行链断掉后续消息
        this.queues.set(sessionKey, next.then(() => undefined, () => undefined));
        return await next;
    }
    async getOrCreateSessionAgent(sessionKey) {
        const sessionIdExists = this.sessions.get(sessionKey);
        const sessionId = sessionIdExists ?? this.createSessionId(sessionKey);
        this.sessions.set(sessionKey, sessionId);
        let agent = this.agents.get(sessionKey);
        if (!agent) {
            agent = await this.dsh.getOrCreate({
                sessionKey,
                sessionId,
                cwd: this.sessionCwds.get(sessionKey) ?? this.opts.defaultCwd,
                modelSelection: this.selectionRef(sessionKey),
            });
            this.agents.set(sessionKey, agent);
        }
        return { agent, sessionId };
    }
    createSessionId(sessionKey) {
        const version = this.sessionVersions.get(sessionKey) ?? 0;
        // 用随机不透明标识，不再把 sessionKey 的无密钥 FNV 哈希暴露在 session ID 里（不可离线关联/枚举）。
        return `qq-${randomBytes(8).toString('hex')}-${this.bootSuffix}-${version}`;
    }
    selectionRef(sessionKey) {
        const existing = this.selectionRefs.get(sessionKey);
        if (existing)
            return existing;
        const ref = {
            current: this.sessionSelections.get(sessionKey) ?? this.defaultSelection(),
        };
        this.selectionRefs.set(sessionKey, ref);
        return ref;
    }
    setSelection(sessionKey, selection) {
        this.sessionSelections.set(sessionKey, selection);
        this.selectionRef(sessionKey).current = selection;
    }
    async resolveSelection(selection) {
        if (this.opts.resolveModelSelection)
            return await this.opts.resolveModelSelection(selection);
        return selection;
    }
    defaultSelection() {
        return {
            provider: this.opts.defaultProvider ?? 'deepseek-official',
            model: this.opts.defaultModel ?? 'deepseek-v4-flash',
        };
    }
}
/** 确定性哈希,把任意 sessionKey 映射到固定长度可用的 session id。 */
export function hashKey(input) {
    let h = 2166136261;
    for (let i = 0; i < input.length; i++) {
        h ^= input.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36);
}
