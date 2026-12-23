import { WebSocket } from 'ws';
import { randomBytes } from 'node:crypto';
function normalizeToken(token) {
    const trimmed = token?.trim();
    if (!trimmed || trimmed === 'undefined' || trimmed === 'null')
        return undefined;
    return trimmed;
}
/**
 * 基于 `ws` 库的默认传输实现(连接 NapCat 的 onebot 正向 WS)。
 * 内置断线自动重连:`connect()` 在首次连上时 resolve;首次失败则 reject(供上层打引导),
 * 此后后台仍按退避自动重连。已在运行的连接意外断开也会自动重连,无需上层干预。
 */
export class WsTransport {
    url;
    ws = null;
    listeners = new Set();
    disposed = false;
    retryTimer = null;
    attempts = 0;
    /** 首个连接尝试是否已经给出最终结论(open resolve / error reject)。 */
    initialSettled = false;
    settleInitial = null;
    authToken;
    constructor(url, token) {
        this.url = url;
        this.authToken = normalizeToken(token);
    }
    get connected() {
        return this.ws?.readyState === 1; // OPEN
    }
    connect() {
        if (this.connected)
            return Promise.resolve();
        this.disposed = false;
        // 每次都开启一轮新的初始连接：重置上次失败留下的结论，避免后续 connect() 返回永不结束的 Promise。
        this.initialSettled = false;
        // 缺少访问 token 一律拒绝；token 只允许发往本机 loopback 的 ws 或任意 wss 端点，不能明文发往远端。
        if (!this.authToken)
            return Promise.reject(new Error('onebot token required'));
        try {
            const u = new URL(this.url);
            const loop = u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]' || u.hostname === '::1';
            if (!(u.protocol === 'wss:' || (u.protocol === 'ws:' && loop)))
                return Promise.reject(new Error('onebot ws endpoint must be loopback ws or wss'));
            // 非回环端点必须走 wss 且使用至少 32 位 token，避免弱口令/明文凭据暴露在网络上。
            if (!loop && this.authToken.length < 32)
                return Promise.reject(new Error('remote onebot endpoint requires token of at least 32 chars'));
        }
        catch { return Promise.reject(new Error('onebot ws url invalid')); }
        return new Promise((resolve, reject) => {
            this.settleInitial = (ok) => (ok ? resolve() : reject(new Error('onebot ws connect failed')));
            this.openSocket(true);
        });
    }
    openSocket(firstAttempt) {
        if (this.disposed)
            return;
        let ws;
        try {
            ws = new WebSocket(this.url, {
                headers: this.authToken ? { Authorization: `Bearer ${this.authToken}` } : undefined,
            });
        }
        catch {
            this.handleError();
            return;
        }
        this.ws = ws;
        ws.on('open', () => {
            if (this.disposed) {
                try {
                    ws.close();
                }
                catch { /* noop */ }
                return;
            }
            this.attempts = 0; // 成功即重置退避
            console.info('[dsh-qq-bridge] onebot ws connected');
            if (firstAttempt)
                this.resolveInitial(true);
        });
        ws.on('message', (data) => {
            try {
                const frame = JSON.parse(String(data));
                for (const cb of this.listeners)
                    cb(frame);
            }
            catch {
                // 忽略非 JSON 帧
            }
        });
        ws.on('error', () => this.handleError());
        ws.on('close', () => {
            this.handleClose();
        });
    }
    resolveInitial(ok) {
        if (this.initialSettled)
            return;
        this.initialSettled = true;
        const fn = this.settleInitial;
        this.settleInitial = null;
        fn?.(ok);
    }
    handleError() {
        if (this.initialSettled === false)
            this.resolveInitial(false); // 首次连接失败 -> reject
        this.scheduleRetry();
    }
    handleClose() {
        this.ws = null;
        if (this.disposed)
            return;
        this.scheduleRetry();
    }
    scheduleRetry() {
        if (this.disposed || this.retryTimer)
            return;
        this.attempts += 1;
        const delay = Math.min(500 * 2 ** this.attempts, 15000);
        this.retryTimer = setTimeout(() => {
            this.retryTimer = null;
            this.openSocket(false);
        }, delay);
    }
    send(frame) {
        return new Promise((resolve, reject) => {
            if (!this.connected || !this.ws)
                return reject(new Error('ws not connected'));
            this.ws.send(JSON.stringify(frame), (err) => (err ? reject(err) : resolve()));
        });
    }
    onFrame(cb) {
        this.listeners.add(cb);
        return () => this.listeners.delete(cb);
    }
    dispose() {
        return new Promise((resolve) => {
            this.disposed = true;
            this.initialSettled = false;
            if (this.retryTimer) {
                clearTimeout(this.retryTimer);
                this.retryTimer = null;
            }
            this.ws?.close();
            this.ws = null;
            this.listeners.clear();
            this.settleInitial = null;
            this.attempts = 0;
            resolve();
        });
    }
}
/**
 * OneBot 客户端:负责收发消息事件、发送动作。
 * 运输层可注入,便于本地回环测试。
 */
export class OnebotClient {
    transport;
    sendAction;
    unsub = null;
    pendingActions = new Map();
    constructor(transport, 
    /** 动作回调路径;默认按协议拼 JSON。可用 in-memory 替换以测试回发。 */
    sendAction) {
        this.transport = transport;
        this.sendAction = sendAction;
    }
    async connect() {
        await this.transport.connect();
        this.unsub = this.transport.onFrame((frame) => this.handleFrame(frame));
    }
    onMessage(cb) {
        return this.transport.onFrame((frame) => {
            if (frame.post_type === 'message')
                cb(frame);
        });
    }
    handleFrame(frame) {
        if (typeof frame.echo !== 'string')
            return;
        const pending = this.pendingActions.get(frame.echo);
        if (!pending)
            return;
        clearTimeout(pending.timer);
        this.pendingActions.delete(frame.echo);
        pending.resolve(frame);
    }
    /** 发送私聊并等待相同 echo 的 OneBot 动作响应，供保活健康探测使用。 */
    async sendPrivateAndWait(userId, message, timeoutMs, _opaqueTag) {
        // echo 只用内部随机不透明请求 ID，不拼接调用方传入的 uid/QQ 号等标识；错误也不回显 echo。
        const echo = `keepalive_${randomBytes(8).toString('hex')}`;
        const response = new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pendingActions.delete(echo);
                reject(new OnebotActionTimeoutError(echo, timeoutMs));
            }, timeoutMs);
            timer.unref?.();
            this.pendingActions.set(echo, { resolve, reject, timer });
        });
        try {
            await this.flush({ action: 'send_private_msg', params: { user_id: userId, message }, echo });
        }
        catch (err) {
            const pending = this.pendingActions.get(echo);
            if (pending)
                clearTimeout(pending.timer);
            this.pendingActions.delete(echo);
            throw err;
        }
        const result = await response;
        if (result.status !== 'ok' || result.retcode !== 0) {
            throw new Error(`OneBot send failed: retcode=${result.retcode}`);
        }
        return result;
    }
    async sendPrivate(userId, message, _replyTarget) {
        const frame = { action: 'send_private_msg', params: { user_id: userId, message }, echo: `p_${Date.now()}` };
        await this.flush(frame);
        return { status: 'ok', retcode: 0, data: null };
    }
    async sendGroup(groupId, message, _replyTarget) {
        const frame = { action: 'send_group_msg', params: { group_id: groupId, message }, echo: `g_${Date.now()}` };
        await this.flush(frame);
        return { status: 'ok', retcode: 0, data: null };
    }
    /** NapCat/SnowLuma 扩展：设置「正在输入」状态。eventType: 1=正在输入/正在回复，2=取消。失败静默（非致命）。 */
    async setInputStatus(userId, eventType = 1) {
        try {
            const frame = { action: 'set_input_status', params: { user_id: String(userId), event_type: eventType }, echo: `i_${Date.now()}` };
            await this.flush(frame);
            return true;
        }
        catch {
            return false;
        }
    }
    /** 拉取被引用消息的原文（NapCat get_msg）；失败/超时返回 null，绝不抛，不能挡住主消息。 */
    async getMsg(messageId, timeoutMs = 3000) {
        const echo = `q_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        const response = new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pendingActions.delete(echo);
                reject(new OnebotActionTimeoutError(echo, timeoutMs));
            }, timeoutMs);
            timer.unref?.();
            this.pendingActions.set(echo, { resolve, reject, timer });
        });
        try {
        // 只把安全整数范围内的纯数字 ID 转成 number；超出范围的 QQ 消息 ID 保留字符串，避免精度丢失取错消息。
        const rawId = String(messageId);
        const numId = /^-?\d+$/.test(rawId) ? Number(rawId) : NaN;
        const id = Number.isSafeInteger(numId) ? numId : rawId;
            await this.flush({ action: 'get_msg', params: { message_id: id }, echo });
        }
        catch {
            const pending = this.pendingActions.get(echo);
            if (pending)
                clearTimeout(pending.timer);
            this.pendingActions.delete(echo);
            return null;
        }
        try {
            const result = await response;
            if (result.status !== 'ok' || result.retcode !== 0)
                return null;
            const data = result.data ?? {};
            if (typeof data.raw_message === 'string')
                return data.raw_message;
            return typeof data.message === 'string' ? data.message : null;
        }
        catch {
            return null;
        }
    }
    async flush(frame) {
        if (this.sendAction) {
            await this.sendAction(frame);
        }
        else {
            await this.transport.send(frame);
        }
    }
    async disconnect() {
        for (const pending of this.pendingActions.values()) {
            clearTimeout(pending.timer);
            pending.reject(new Error('onebot client disconnected'));
        }
        this.pendingActions.clear();
        this.unsub?.();
        this.unsub = null;
        await this.transport.dispose();
    }
}
export class OnebotActionTimeoutError extends Error {
    timeoutMs;
    name = 'OnebotActionTimeoutError';
    constructor(_echo, timeoutMs) {
        super(`OneBot action timeout after ${timeoutMs}ms`);
        this.timeoutMs = timeoutMs;
    }
}
