import { stat, open } from 'node:fs/promises';
/**
 * Experimental input source for the "single QQ account + My Computer" flow.
 *
 * NapCat may log self-sent messages in a timestamped, structured line, e.g.:
 *   MM-DD HH:mm:ss [info] <account-label> | 发送 -> ... <command-prefix><text>
 * (示例刻意使用占位符，不含真实账号、QQ 号或设备路由。)
 *
 * In some setups these messages are not pushed as OneBot message events even
 * when reportSelfMessage=true. This tailer turns matching log lines into the
 * same internal private-message shape consumed by MessageRouter.
 */
export class NapcatSelfLogInput {
    opts;
    timer = null;
    offset = 0;
    rest = '';
    seq = 0;
    polling = false;
    stopped = false;
    constructor(opts) {
        this.opts = opts;
    }
    async start(onMessage) {
        if (this.timer)
            return;
        this.stopped = false;
        if (!this.opts.replayOnStart) {
            try {
                this.offset = (await stat(this.opts.logPath)).size;
            }
            catch {
                this.offset = 0;
            }
        }
        await this.poll(onMessage);
        const interval = this.opts.pollIntervalMs ?? 1000;
        this.timer = setInterval(() => {
            void this.poll(onMessage);
        }, interval);
    }
    stop() {
        // 停用后让在途轮询失效：即使已经读到数据，也不再投递任何消息。
        this.stopped = true;
        if (this.timer)
            clearInterval(this.timer);
        this.timer = null;
    }
    async poll(onMessage) {
        if (this.polling || this.stopped) return; // 串行化轮询：慢读时不会并发读写 offset/rest 造成重复投递
        this.polling = true;
        try {
            await this.pollUnsafe(onMessage);
        } catch { /* 读失败静默等待下一次轮询；偏移保持不变，文件恢复后可续读 */ }
        finally { this.polling = false; }
    }
    async pollUnsafe(onMessage) {
        let size;
        try {
            size = (await stat(this.opts.logPath)).size;
        }
        catch {
            return;
        }
        // Log rotated or truncated.
        if (size < this.offset) {
            this.offset = 0;
            this.rest = '';
        }
        if (size === this.offset)
            return;
        // 只按增量读取（单次最多 256KB），不再每轮读整份日志；日志暴涨也只处理最近一段。
        const MAX_POLL_BYTES = 256 * 1024;
        if (size - this.offset > MAX_POLL_BYTES) { this.offset = size - MAX_POLL_BYTES; this.rest = ''; }
        const len = size - this.offset;
        const buf = Buffer.alloc(len);
        let fd;
        try {
            fd = await open(this.opts.logPath, 'r');
            let pos = 0;
            while (pos < len) {
                const { bytesRead } = await fd.read(buf, pos, len - pos, this.offset + pos);
                if (bytesRead <= 0) break;
                pos += bytesRead;
            }
            this.offset += pos;
        } finally { try { await fd?.close(); } catch { } }
        const chunk = buf.subarray(0, Math.max(0, this.offset - (size - len))).toString('utf8');
        const lines = (this.rest + chunk).split(/\r?\n/);
        this.rest = lines.pop() ?? '';
        // 未完成行残留设硬上限：持续无换行的超长内容直接丢弃，避免 rest 跨轮询无限增长。
        if (this.rest.length > 65536) this.rest = '';
        for (const line of lines) {
            if (this.stopped) return;
            const parsed = parseNapcatSelfLogLine(line, {
                selfQq: this.opts.selfQq,
                commandPrefix: this.opts.commandPrefix,
            });
            if (!parsed)
                continue;
            onMessage({
                post_type: 'message',
                message_type: 'private',
                user_id: parsed.userId,
                raw_message: parsed.rawMessage,
                message_id: Date.now() + this.seq++,
                sub_type: 'friend',
            });
        }
    }
}
export function parseNapcatSelfLogLine(line, opts) {
    const clean = stripAnsi(line);
    // 只接受完整、结构化的日志行（时间戳 + 级别 + 发送标记）；原始日志里的裸片段或伪造片段一律不当作授权命令。
    if (!/^\d{2}-\d{2} \d{2}:\d{2}:\d{2}\s+\[[a-zA-Z]+\]\s+/.test(clean)) return null;
    const marker = '发送 -> ';
    const idx = clean.indexOf(marker);
    if (idx < 0)
        return null;
    const body = clean.slice(idx + marker.length);
    const privateMatch = /^私聊 \((\d+)\) (.*)$/.exec(body);
    if (privateMatch) {
        const userId = Number(privateMatch[1]);
        const rawMessage = privateMatch[2].trim();
        if (!Number.isFinite(userId) || userId !== opts.selfQq)
            return null;
        if (!rawMessage.startsWith(opts.commandPrefix))
            return null;
        return { userId, rawMessage };
    }
    const deviceMatch = /^移动设备\s+(.*)$/.exec(body);
    if (deviceMatch) {
        // “移动设备”分支没有可核验的发送账号，默认关闭；确需使用须部署者显式开启 allowMobileDevice。
        if (opts.allowMobileDevice !== true) return null;
        const rawMessage = deviceMatch[1].trim();
        if (!rawMessage.startsWith(opts.commandPrefix))
            return null;
        return { userId: opts.selfQq, rawMessage };
    }
    return null;
}
function stripAnsi(input) {
    return input.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '');
}
