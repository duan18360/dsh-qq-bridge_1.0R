/**
 * C 骨架:消息分发器。注册 handler,按前缀 + 匹配路由。
 */
/** 引用回复里 NapCat 只给 id、常不给原文。这里先查回被引用那句并塞进 CQ 段的 text=，
 *  后面 handlers/agent.js 的 sanitizeCqText 就能把原话独立成行；查不到就原样放行，绝不阻断消息。 */
async function withQuotedText(raw, resolveQuote) {
    const t = String(raw ?? '');
    if (!resolveQuote || !t.includes('[CQ:reply,'))
        return t;
    const m = t.match(/\[CQ:reply,id=(-?\d+)[^\]]*\]/);
    if (!m || /\btext=/.test(m[0]))
        return t;
    let quoted = null;
    try {
        quoted = await resolveQuote(m[1]);
    }
    catch {
        quoted = null;
    }
    const text = String(quoted ?? '')
        .replace(/\[CQ:[^\]]*\]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 200);
    if (!text)
        return t;
    return t.replace(m[0], `[CQ:reply,id=${m[1]},text=${encodeURIComponent(text)}]`);
}
export class MessageRouter {
    gate;
    outbound;
    pendingReply;
    resolveQuote;
    typing;
    handlers = new Map();
    constructor(gate, outbound, pendingReply, resolveQuote = undefined, typing = undefined, isAdmin = undefined) {
        this.gate = gate;
        this.outbound = outbound;
        this.pendingReply = pendingReply;
        this.resolveQuote = resolveQuote;
        this.typing = typing;
        this.isAdmin = isAdmin ?? (typeof gate.isAdmin === 'function' ? (evt) => gate.isAdmin(evt) : undefined);
    }
    register(handler) {
        this.handlers.set(handler.name, handler);
        return () => this.handlers.delete(handler.name);
    }
    /**
     * 处理一条入站消息:
     * 1. 白名单过滤
     * 2. 前缀剥离
     * 3. 按注册顺序匹配 handler。
     * 返回是否被消费(被 router 处理且至少一个 handler 匹配)。
     */
    async route(evt) {
        if (!this.gate.allow(evt))
            return false;
        const scope = evt.message_type === 'private' ? 'private' : 'group';
        const enriched = await withQuotedText(evt.raw_message, this.resolveQuote);
        const payload = this.gate.stripPrefix(enriched);
        if (payload === null)
            return false;
        const targetId = scope === 'private' ? evt.user_id : evt.group_id;
        const respond = async (text) => {
            try {
                await this.outbound(scope, targetId, text, evt.reply_target);
            }
            catch (err) {
                // 不记录收件人 ID 或原始异常（可能含本机路径/凭据）；只留固定错误码。
                const code = err && typeof err.code === 'string' && /^[A-Z0-9_]{1,40}$/.test(err.code) ? err.code : 'SEND_FAILED';
                console.warn(`[dsh-qq-bridge] outbound send failed: scope=${scope} code=${code}`);
            }
        };
        const ctx = {
            userId: evt.user_id,
            scope,
            groupId: evt.group_id,
            payload,
            respond,
            typing: this.typing
                ? (on) => this.typing(scope, targetId, on)
                : async () => false,
        };
        if (await this.pendingReply?.handle(ctx))
            return true;
        let consumed = false;
        for (const handler of this.handlers.values()) {
            if (handler.test(payload)) {
                consumed = true;
                // 管理类指令（/model /permission /dir /new-session /reasoningEff 等）只允许所有者本人；白名单好友即使通过聊天准入也不能调用。
                if (handler.ownerOnly === true && typeof this.isAdmin === 'function' && !this.isAdmin(evt)) {
                    await respond('该指令仅限管理员使用。');
                    if (!handler.continueAfterRun) return true;
                    continue;
                }
                await handler.run(ctx);
                if (!handler.continueAfterRun)
                    return true;
            }
        }
        return consumed;
    }
}
