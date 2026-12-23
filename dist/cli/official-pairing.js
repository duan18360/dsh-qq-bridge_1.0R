import { randomBytes } from 'node:crypto';
import { QQBot } from '@tencent-connect/qqbot-nodejs';
const ERROR_ONLY_LOGGER = {
    info() { },
    warn() { },
    debug() { },
    error(msg) {
        console.error('[dsh-qq-bridge] official bot client error (details suppressed)');
    },
};
export function createOfficialPairCode() {
    return randomBytes(12).toString('hex').toUpperCase();
}
export async function pairOfficialAdmin(options, bot) {
    if (!options || typeof options.pairCommand !== 'string' || options.pairCommand.trim().length < 6)
        throw new Error('配对命令无效。');
    const client = bot ?? new QQBot({
        appId: options.appId,
        appSecret: options.appSecret,
        ...(options.sandbox ? { baseUrl: 'https://sandbox.api.sgroup.qq.com' } : {}),
        logger: ERROR_ONLY_LOGGER,
    });
    const timeoutMs = options.timeoutMs ?? 120_000;
    const successMessage = options.successMessage ?? '配对成功';
    const abort = new AbortController();
    return new Promise((resolve, reject) => {
        let settled = false;
        const timeout = setTimeout(() => {
                settle(() => reject(new Error('等待配对消息超时；请检查机器人配置后重试配对。')));
        }, timeoutMs);
        const settle = (finish) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timeout);
            abort.abort();
            try {
                client.stop();
            }
            catch {
                // stop best effort:setup 即将退出临时配对监听。
            }
            finish();
        };
        client
            .on('ready', () => {
            options.onReady?.();
        })
            .on('resumed', () => {
            options.onReady?.();
        })
            .on('error', () => {
                settle(() => reject(new Error('配对连接出错；请检查机器人配置后重试。')));
        })
            .on('message', (_ctx, msg) => {
            if (settled || !msg || typeof msg.content !== 'string') return;
            if (normalizePairingText(msg.content) !== normalizePairingText(options.pairCommand))
                return;
            // 配对码在匹配瞬间原子占用（一次性）：重复消息不会再次回复或绑定；回复确认失败不能报告配对成功。
            settled = true;
            clearTimeout(timeout);
            abort.abort();
            try { client.stop(); } catch { /* noop */ }
            Promise.resolve().then(() => client.sendText(msg.replyTarget, successMessage)).then(() => resolve(msg.senderId), () => reject(new Error('配对确认回复失败，配对未完成。')));
        });
        client.start(abort.signal).catch((err) => {
            settle(() => reject(new Error('无法启动配对连接；请检查机器人配置后重试。')));
        });
    });
}
async function replyAndResolvePairing(client, msg, successMessage, settle, resolve) {
    try {
        await client.sendText(msg.replyTarget, successMessage);
    }
    catch (err) {
        console.warn('配对成功，但回复 QQ 配对确认失败（详细诊断已脱敏）。');
    }
    settle(() => resolve(msg.senderId));
}
function normalizePairingText(text) {
    return text.trim().replace(/\s+/g, ' ');
}
