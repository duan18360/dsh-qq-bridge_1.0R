import { parseQqControlBlocks } from './control.js';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { delimiter, join } from 'node:path';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
// 公开版：所有个人目录均可由部署者通过环境变量指定，默认落在当前用户主目录的通用数据目录。
const DSH_QQ_HOME = process.env.DSH_QQ_HOME || join(homedir(), '.dsh');
const DSH_QQ_DATA_DIR = process.env.DSH_QQ_BRIDGE_DATA_DIR || join(DSH_QQ_HOME, 'qqbridge');
const COMPANION_HOME = process.env.DSH_QQ_COMPANION_DIR || join(homedir(), '.dsh-qq-companion');
const STICKER_DIR = process.env.DSH_QQ_STICKER_DIR || join(COMPANION_HOME, 'stickers');
/** 最近几轮原话落盘（仅在部署者显式开启转录时使用），用于插件重载后的会话回放。 */
const RECENT_FILE = join(DSH_QQ_DATA_DIR, 'recent-turns.jsonl');
const RECENT_MAX = 8;
const RECENT_DEEP_MAX = 40;
const DIGEST_MAX_LINES = 10;
const DIGEST_TEXT = 90;
const RECENT_FILE_MAX = 256 * 1024;
const BRIDGE_ERROR_LOG = join(DSH_QQ_DATA_DIR, 'bridge-errors.log');
const BRIDGE_ERROR_LOG_MAX = 256 * 1024;
const BRIDGE_ERROR_TEXT_MAX = 4000;
const BRIDGE_ERROR_BACKUP_MAX_MULTIPLIER = 4;
/** 仅匹配 DSH 宿主自己的会话 id 冲突报错，避免工具/供应商报错里带 already exists 就误重置会话。 */
const SESSION_EXISTS_ERROR = /^session\s+(["'`])([A-Za-z0-9._:-]+)\1\s+already exists\b/i;
/** 轮换 ack 文案时记住上一次用的下标，避免连着两轮用同一句。 */
let lastAckIdx = -1;

/** 不抛异常的字符串化：任意被 throw 的值（含 Object.create(null)）都不能让 catch 再崩一次。 */
function safeString(value, fallback = '') {
    if (value === undefined || value === null)
        return fallback;
    try {
        const text = String(value);
        return typeof text === 'string' ? text : fallback;
    }
    catch {
        return fallback;
    }
}
function safeErrorMessage(err) {
    try {
        if (!(err instanceof Error))
            return safeString(err, 'Unprintable error');
        let message;
        let name;
        try { message = err.message; } catch { /* hostile getter */ }
        try { name = err.name; } catch { /* hostile getter */ }
        return safeString(message, '') || safeString(name, 'Error') || 'Error';
    }
    catch {
        return 'Unprintable error';
    }
}
function safeUserMessage(err) {
    try {
        const text = err?.userMessage;
        if (typeof text !== 'string' || !text.trim()) return undefined;
        const s = text.trim().slice(0, 300);
        // 用户可见错误必须固定/净化：包含绝对路径、URL、凭据样式、长数字标识（QQ等）或凭据关键词的一律不透传，改用固定兜底文案。
        if (/[A-Za-z]:[\\/]|\/(?:home|Users|tmp|var|etc)\/|sk-|Bearer\s|https?:\/\/|\b\d{5,}\b|token|password|secret/i.test(s)) return undefined;
        return s;
    }
    catch {
        return undefined;
    }
}
function isAgentTimeoutError(err) {
    try {
        return err instanceof AgentTimeoutError;
    }
    catch {
        return false;
    }
}
/** 内部报错只落本地：单行、截断、抹掉常见凭据样式、活跃/轮转日志都有上限，同步写失败不挡回话。 */
export function logBridgeError(sessionKey, rawMsg) {
    try {
        mkdirSync(DSH_QQ_DATA_DIR, { recursive: true, mode: 0o700 });
        const key = safeString(sessionKey, '?')
            .replace(/(?:\x1b\[|\x9b)[0-?]*[\x20-\x2f]*[@-~]/g, '')
            .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, ' ')
            .replace(/\d{5,}/g, '[id]')
            .slice(0, 120) || '?';
        const clipped = safeString(rawMsg, '<unprintable error>').slice(0, BRIDGE_ERROR_TEXT_MAX * 4);
        const safe = clipped
            .replace(/(?:\x1b\[|\x9b)[0-?]*[\x20-\x2f]*[@-~]/g, '')
            .replace(/sk-[A-Za-z0-9_-]{8,}/g, 'sk-<redacted>')
            .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '<redacted-google-key>')
            .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '<redacted-aws-key>')
            .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, '<redacted-github-token>')
            .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '<redacted-slack-token>')
            .replace(/Bearer\s+[A-Za-z0-9._~+\/-]+/gi, 'Bearer <redacted>')
            .replace(/[A-Za-z]:[\\/][^\s"'<>|]+/g, '[path]')
            .replace(/\/(?:home|Users|tmp|var|etc|root)\/[^\s"'<>|]+/g, '[path]')
            .replace(/\bBasic\s+[A-Za-z0-9+/=]{8,}/gi, 'Basic <redacted>')
            .replace(/(?<![A-Za-z0-9_])(["']?(?:x-api-key|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|id[_-]?token|token|secret|client[_-]?secret|private[_-]?key|subscription[_-]?key|secret[_-]?key|key|password|passwd|pwd|authorization|auth)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s&;,'"}]+)/gi, '$1"<redacted>"')
            .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, (ch) => {
                if (ch === '\n' || ch === '\r')
                    return ' \\n ';
                return `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`;
            })
            .slice(0, BRIDGE_ERROR_TEXT_MAX);
        if (existsSync(BRIDGE_ERROR_LOG) && statSync(BRIDGE_ERROR_LOG).size > BRIDGE_ERROR_LOG_MAX) {
            const backup = BRIDGE_ERROR_LOG + '.1';
            if (existsSync(backup))
                unlinkSync(backup);
            if (statSync(BRIDGE_ERROR_LOG).size > BRIDGE_ERROR_LOG_MAX * BRIDGE_ERROR_BACKUP_MAX_MULTIPLIER) {
                writeFileSync(BRIDGE_ERROR_LOG, '', 'utf8');
            }
            else {
                renameSync(BRIDGE_ERROR_LOG, BRIDGE_ERROR_LOG + '.1');
                if (statSync(backup).size > BRIDGE_ERROR_LOG_MAX)
                    writeFileSync(backup, '[previous oversized log truncated]\n', 'utf8');
            }
        }
        appendFileSync(BRIDGE_ERROR_LOG, `[${new Date().toISOString()}] ${key}: ${safe}\n`, { encoding: 'utf8', mode: 0o600 });
    }
    catch { /* 日志失败不能挡住回话 */ }
}

/** 只对「在吗 / 在不在」这类询问回一句在。问进度（好了吗/怎么样了/进度）不算，那是问事，不能拿 ack 顶上。 */
/**
 * 入站文本清洗：去掉 [CQ:...] 标志段，并把引用回复里被引用的原文独立成行。
 * 原样带着前一条消息全文 + 本次新内容，会把一大坨糊在一起，所以把引用原文独立成行。
 */
function sanitizeCqText(raw) {
    let t = String(raw == null ? '' : raw);
    const reply = t.match(/\[CQ:reply,[^\]]*\]/);
    if (reply) {
        const m = reply[0].match(/\btext=([^,\]]*)/);
        let quoted = '';
        if (m && m[1]) {
            try { quoted = decodeURIComponent(m[1]); } catch { quoted = m[1]; }
            quoted = quoted.replace(/\[CQ:[^\]]*\]/g, '').replace(/\s+/g, ' ').trim();
        }
        if (quoted) {
            const cut = quoted.length > 60 ? `${quoted.slice(0, 60)}…` : quoted;
            t = t.replace(reply[0], `「引用你刚说的：${cut}」\n`);
        } else {
            t = t.replace(reply[0], '');
        }
    }
    t = t.replace(/\[CQ:[^\]]*\]/g, '');
    return t.replace(/\n{3,}/g, '\n\n').trim();
}

function isPingText(raw) {
    const t = sanitizeCqText(raw);
    if (t === '') return false;
    return /(在吗|在不在|人呢|还在吗|在么|在嘛)/.test(t);
}
// 图片转写：只允许访问 QQ 官方图片 CDN 的 https 地址，禁止重定向，限 5MB/8s，按文件头识别 MIME；不做任意 URL 抓取。
const IMAGE_HOST_SUFFIXES = ['qq.com', 'qq.com.cn', 'qpic.cn', 'gtimg.cn'];
function extractSafeImageUrls(payload) {
    const out = []; const re = /\[CQ:image,([^\]]*)\]/gi; let m;
    while ((m = re.exec(String(payload ?? ''))) && out.length < 4) {
        const um = /\burl=([^,\]]+)/i.exec(m[1]); if (!um) continue;
        let raw = um[1].replace(/&amp;/g, '&');
        try { raw = decodeURIComponent(raw); } catch { /* 已解码或含非法转义：按原样解析 */ }
        try {
            const u = new URL(raw);
            if (u.protocol !== 'https:') continue;
            const h = u.hostname.toLowerCase();
            if (!IMAGE_HOST_SUFFIXES.some((s) => h === s || h.endsWith('.' + s))) continue;
            if (!out.includes(u.href)) out.push(u.href);
        } catch { /* 非法 URL 跳过 */ }
    }
    return out;
}
function sniffImageMime(buf) {
    if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
    if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
    if (buf.length >= 6 && buf.slice(0, 3).toString('latin1') === 'GIF') return 'image/gif';
    if (buf.length >= 12 && buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
    return '';
}
async function loadImageDataUrl(url) {
    const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 8000); timer.unref?.();
    try {
        const res = await fetch(url, { signal: ctl.signal, redirect: 'error' });
        if (!res.ok) return '';
        const len = Number(res.headers.get('content-length') || 0);
        if (len > 5 * 1024 * 1024) return '';
        // 流式累计读取，超过 5MB 立刻取消响应体：不信任/不依赖 Content-Length，也不会先把超大响应整个读进内存。
        const reader = res.body && typeof res.body.getReader === 'function' ? res.body.getReader() : null;
        if (!reader) return '';
        const chunks = []; let total = 0;
        try {
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                if (!value) continue;
                total += value.byteLength;
                if (total > 5 * 1024 * 1024) { try { await reader.cancel(); } catch { } return ''; }
                chunks.push(Buffer.from(value));
            }
        }
        catch { try { await reader.cancel(); } catch { } return ''; }
        if (!total) return '';
        const buf = Buffer.concat(chunks); const mime = sniffImageMime(buf);
        if (!mime) return '';
        return `data:${mime};base64,${buf.toString('base64')}`;
    } catch { return ''; }
    finally { clearTimeout(timer); }
}

let stickerCache = null;
function loadStickerIndex() {
    if (stickerCache) return stickerCache;
    try {
        const idx = JSON.parse(readFileSync(join(STICKER_DIR, 'index.json'), 'utf8'));
        stickerCache = Array.isArray(idx.entries) ? idx.entries : [];
    } catch { stickerCache = []; }
    return stickerCache;
}
/** [[表情:名字或ID]] → 由可选的表情辅助脚本单独发出，这里把标记从正文里摘掉。 */
function expandStickerMarkers(text) {
    const src = String(text);
    const desc = stickerDescriptionOf(src);
    const stripped = src.replace(/\[\[(?:表情|sticker)[:：]\s*([^\]]+?)\]\]/gi, '');
    return desc ? `${stripped}\n${desc}` : stripped;
}
/** 给本次发出的表情包拼一段人话描述；无标记返回空串。 */
function stickerDescriptionOf(text) {
    // 发表情包时不再附 〔表情包〕文字解释，图本身就是话（历史行为，保留空实现）。
    return '';
    /* eslint-disable no-unreachable */
    try {
        const src = String(text ?? '');
        if (!/\[\[(?:表情|sticker)[:：]/i.test(src)) return '';
        const lines = [];
        const seen = new Set();
        const re = /\[\[(?:表情|sticker)[:：]\s*([^\]]+?)\]\]/gi;
        let m;
        while ((m = re.exec(src))) {
            const token = m[1].trim();
            const entries = loadStickerIndex();
            const hit = entries.find((e) => e.id === token || e.file === token || e.file.replace(/\.[^.]+$/, '') === token);
            if (!hit) continue;
            const line = `〔表情包〕${hit.description || hit.file}`;
            if (seen.has(line)) continue;
            seen.add(line);
            lines.push(line);
        }
        return lines.join('\n');
    } catch { return ''; }
}
/** 抽出正文里所有表情标记的 token（去重，保序）。 */
function extractStickerTokens(text) {
    const out = [];
    const re = /\[\[(?:表情|sticker)[:：]\s*([^\]]+?)\]\]/gi;
    let m;
    while ((m = re.exec(String(text ?? '')))) out.push(m[1].trim());
    return [...new Set(out)];
}
const STICKER_HELPER = process.env.DSH_QQ_STICKER_HELPER || join(COMPANION_HOME, 'qq_send_sticker.mjs');
/** 异步子进程统一封装：有界超时、不阻塞事件循环、只保留固定长度输出片段（不回显到聊天）。
 *  返回 { status, stdout, stderr }；启动失败/超时 status=null。 */
const CHILD_CONCURRENCY_LIMIT = 2;
const CHILD_WAITING_LIMIT = 32;
let activeChildJobs = 0;
const waitingChildJobs = [];
const activeVoiceFiles = new Set();
function runChild(command, args, { timeoutMs = 25000, env } = {}) {
    return new Promise((resolve) => {
        const start = () => {
            activeChildJobs += 1;
            let child;
            let settled = false;
            let timer;
            let out = ''; let err = '';
            const finish = (result) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                activeChildJobs = Math.max(0, activeChildJobs - 1);
                const next = waitingChildJobs.shift();
                if (next) next(); // 唤醒下一个等待者（它会把 activeChildJobs 加回来）
                resolve(result);
            };
            try {
                child = spawn(command, args, { windowsHide: true, env: env ?? process.env, stdio: ['ignore', 'pipe', 'pipe'] });
            }
            catch { finish({ status: null, stdout: '', stderr: '' }); return; }
            // 超时只发强制终止信号，不立即释放并发槽位；等子进程真正 close 后再 finish，避免实际进程数超过上限。
            timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { } }, timeoutMs);
            timer.unref?.();
            child.stdout?.on('data', (d) => { if (out.length < 4096) out += String(d); });
            child.stderr?.on('data', (d) => { if (err.length < 4096) err += String(d); });
            // 'error' 也可能只是发送终止信号失败，进程本身可能仍在运行；槽位只在 'close' 确认结束后释放（Node 在 spawn 失败时也会补发 close）。
            child.on('error', () => { });
            child.on('close', (code) => finish({ status: code, stdout: out, stderr: err }));
        };
        // 异步子进程受控并发（默认最多 2 个同时跑）且等待队列有硬上限；队列满时直接返回失败，由调用方回退为纯文字。
        if (activeChildJobs >= CHILD_CONCURRENCY_LIMIT) {
            if (waitingChildJobs.length >= CHILD_WAITING_LIMIT) { resolve({ status: null, stdout: '', stderr: '' }); return; }
            waitingChildJobs.push(start);
        }
        else start();
    });
}
/** 用可选辅助脚本把表情包逐张发给所有者（异步、逐张 await，不阻塞其他会话）。 */
async function sendStickers(tokenList) {
    for (const token of tokenList) {
        try {
            const r = await runChild(process.execPath, [STICKER_HELPER, token], { timeoutMs: 25000 });
            const line = String(r.stdout || '').trim() || String(r.stderr || '').trim();
            voiceDbg(`[sticker] exit=${r.status} outLen=${line.length}`);
        }
        catch {
            voiceDbg('[sticker] helper failed');
        }
    }
}
// ===== 语音（[[语音:文字]] / [[voice:文字]]）=====
const VOICE_DIR = process.env.DSH_QQ_VOICE_DIR || join(COMPANION_HOME, 'voice');
const VOICE_TTS_PY = `${VOICE_DIR}/tts.py`;
// edge_tts 的额外依赖目录可由部署者配置；默认用当前用户目录，不含任何个人路径。
const VOICE_PYLIBS = process.env.DSH_QQ_VOICE_PYLIBS || join(DSH_QQ_HOME, 'pylibs');
// Python 解释器优先取环境变量，其次 PATH 中的通用名称。
const VOICE_PYTHONS = [process.env.DSH_QQ_PYTHON, process.env.DSH_PYTHON, 'python3', 'python'].filter(Boolean);
const VOICE_NODE = process.env.DSH_QQ_NODE || process.execPath;
const VOICE_MP3_TO_SILK = process.env.DSH_QQ_MP3_TO_SILK || join(DSH_QQ_DATA_DIR, 'mp3_to_silk.mjs');
const VOICE_PREFIX = 'DEEPSEEKVOICE:';
function voiceDbg(m) { try { globalThis.__qqDbg?.('[voice] ' + m); } catch { } }
/** 是否可用：python + edge-tts 都就位。 */
function voiceReady() {
    return existsSync(VOICE_TTS_PY);
}
/**
 * 流式模式下 [[语音:...]] 可能被切成两半，所以先把缓冲区里未闭合的语音标记整段扣住，
 * 等后续增量补齐再结算，避免被拆碎发出去。
 * 注意：这是「调用级别」的判断——本段结尾若停在半个标记上，就把这个从未闭合的 `[[` 起整段扣住。
 */
function holdUnfinishedVoice(buf) {
    const s = String(buf ?? '');
    if (!s) return { ready: '', held: '' };
    const starts = [];
    let from = 0;
    for (;;) {
        const i = s.indexOf('[[', from);
        if (i < 0) break;
        starts.push(i);
        from = i + 2;
    }
    if (!starts.length) return { ready: s, held: '' };
    const last = starts[starts.length - 1];
    const tail = s.slice(last);
    if (tail.includes(']]')) return { ready: s, held: '' };
    // 结尾挂着未闭合标记：只有它可能是语音/表情（含半截关键词、冒号或正文）时才扣，其它（比如正常 [[]] 文本）照常发。
    const inner = tail.slice(2);
    const keyword = ['语音', 'voice', '表情', 'sticker', '嗲'].some((k) => k.startsWith(inner) || inner.startsWith(k + ':') || inner.startsWith(k + '：'));
    if (!keyword) return { ready: s, held: '' };
    return { ready: s.slice(0, last), held: tail };
}
/** 语音文件只留最近若干条，免得越攒越多占满盘。 */
function pruneVoiceDir(keep = 40) {
    try {
        const files = readdirSync(VOICE_DIR)
            .filter((n) => /\.(mp3|silk)$/i.test(n))
            .map((n) => {
                const p = join(VOICE_DIR, n);
                try { return { p, n, m: statSync(p).mtimeMs }; } catch { return null; }
            })
            .filter(Boolean)
            .sort((a, b) => b.m - a.m);
        // 按语音条（同名 mp3/silk 成对）保留最近 keep 条，两个扩展名一起清理，避免实际发送的 silk 无限累积。
        const baseOf = (n) => n.replace(/\.(mp3|silk)$/i, '');
        const keepBase = new Set(files.map((f) => baseOf(f.n)).slice(0, keep));
        const nowMs = Date.now();
        for (const old of files) {
            if (keepBase.has(baseOf(old.n))) continue;
            if (activeVoiceFiles.has(String(old.p).replace(/\\/g, '/'))) continue; // 仍在本轮发送队列中的语音文件绝不清理
            // 新生成的文件可能还在本轮发送队列里等待发出：10 分钟内的文件不清理，避免删掉待发送语音。
            if (nowMs - old.m < 10 * 60 * 1000) continue;
            try { unlinkSync(old.p); } catch { }
        }
    } catch { }
}
/** 把文字合成为 qq 语音用 mp3，返回绝对路径；失败返回 null（调用方回退成文字）。 */
async function synthVoice(text) {
    const t = String(text).trim();
    if (!t || !voiceReady()) return null;
    try {
        mkdirSync(VOICE_DIR, { recursive: true });
        pruneVoiceDir();
        const out = join(VOICE_DIR, `v-${Date.now()}-${Math.floor(Math.random() * 1e6)}.mp3`).replace(/\\/g, '/');
        let mp3 = null;
        const ttsEnv = { ...process.env, PYTHONPATH: process.env.PYTHONPATH ? `${VOICE_PYLIBS}${delimiter}${process.env.PYTHONPATH}` : VOICE_PYLIBS };
        for (const py of VOICE_PYTHONS) {
            try {
                const r = await runChild(py, [VOICE_TTS_PY, t, out], { timeoutMs: 60000, env: ttsEnv });
                if (r.status === 0 && existsSync(out) && statSync(out).size >= 512) { mp3 = out; break; }
                voiceDbg(`tts exit=${r.status}`);
            } catch { voiceDbg('tts threw'); }
        }
        if (!mp3) return null;
        const silk = mp3.replace(/\.mp3$/i, '.silk');
        try {
            const c = await runChild(VOICE_NODE, [VOICE_MP3_TO_SILK, mp3, silk], { timeoutMs: 120000 });
            if (c.status === 0 && existsSync(silk) && statSync(silk).size > 512) { activeVoiceFiles.add(silk.replace(/\\/g, '/')); return silk; }
            voiceDbg(`silk convert failed exit=${c.status}`);
        } catch { voiceDbg('silk convert threw'); }
        activeVoiceFiles.add(mp3.replace(/\\/g, '/'));
        return mp3;
    } catch {
        voiceDbg('tts threw');
        return null;
    }
}
/**
 * 把一段文本拆成「文字段 / 语音段」的有序队列；语音段带上合成好的文件路径。
 * 语音合成失败时该段退化成普通文字，保证话一定能送到。
 */
async function planVoiceSegments(text) {
    const segs = [];
    let last = 0;
    const re = /\[\[(?:语音|voice)[:：]\s*([\s\S]*?)\]\]/gi;
    let m;
    while ((m = re.exec(text))) {
        const before = text.slice(last, m.index);
        if (before.trim()) segs.push({ kind: 'text', text: before });
        const said = String(m[1]).trim();
        const file = said ? await synthVoice(said) : null;
        if (file) segs.push({ kind: 'voice', file, said });
        else if (said) segs.push({ kind: 'text', text: said }); // 兜底：发不出来就老老实实写字
        last = m.index + m[0].length;
    }
    const tail = text.slice(last);
    if (tail.trim()) segs.push({ kind: 'text', text: tail });
    return segs;
}
/** 多条短消息之间的间隔(ms)：像人一样一句一句连着发，不糊成一大坨。 */
const SEGMENT_GAP_MS = 450;
const sleepMs = (ms) => new Promise((resolve) => { const t = setTimeout(resolve, ms); t.unref?.(); });
/** 按顺序逐段发送；文字段先按空行/||| 切成段，再按 maxLen 兜底切分，段与段之间留一点间隔。 */
async function sendSegments(segs, respond) {
    const normVoicePath = (p) => String(p ?? '').replace(/\\/g, '/');
    let sentCount = 0;
    const sendOne = async (text) => {
        if (sentCount > 0) await sleepMs(SEGMENT_GAP_MS);
        sentCount += 1;
        await respond(text);
    };
    const unsentVoice = new Set(segs.filter((s) => s.kind === 'voice').map((s) => normVoicePath(s.file)));
    try {
        for (const seg of segs) {
            if (seg.kind === 'voice') {
                const key = normVoicePath(seg.file);
                try {
                    await sendOne(`[CQ:record,file=file:///${seg.file}]`);
                    unsentVoice.delete(key); activeVoiceFiles.delete(key);
                }
                catch (e) {
                    // 发送结果不确定（底层仍在进行）：保留活动标记，防止其他会话清理掉可能还在读取的文件。
                    if (e && e.code === 'QQ_SEND_UNCERTAIN') {
                        unsentVoice.delete(key);
                        // 等底层发送 Promise 真正落定（成功或失败）后，再解除活动文件标记，避免永久残留或提前误删。
                        const settle = () => activeVoiceFiles.delete(key);
                        if (e.uncertainSend && typeof e.uncertainSend.then === 'function') Promise.resolve(e.uncertainSend).then(settle, settle);
                        else settle();
                    }
                    throw e;
                }
            } else {
                const maxLen = seg.maxLen ?? 4500;
                const blocks = String(seg.text ?? '')
                    .split(/\|\|\|/)
                    .flatMap((b) => b.split(/\n\s*\n/));
                for (const block of blocks) {
                    const one = block.trim();
                    if (!one) continue;
                    for (const part of splitText(expandStickerMarkers(one), maxLen)) await sendOne(part);
                }
            }
        }
    }
    finally {
        // 前面的段失败导致后面已合成语音不会再发送：解除这些未尝试文件的活动标记，允许后续清理。
        for (const f of unsentVoice) activeVoiceFiles.delete(f);
    }
}
globalThis.__qqDbg = (m) => {
    if (process.env.DSH_QQ_DEBUG !== '1') return; // 公开版默认关闭内容调试日志；显式开启也只写固定摘要，不写原文/ID
    try {
        const p = join(DSH_QQ_DATA_DIR, 'bridge-debug.log');
        mkdirSync(DSH_QQ_DATA_DIR, { recursive: true });
        if (existsSync(p) && statSync(p).size > 256 * 1024) writeFileSync(p, '', 'utf8'); // 有上限：超限清空重写
        appendFileSync(p, new Date().toISOString() + ' [agent.js] ' + String(m).replace(/[0-9]{5,}/g, '[id]').slice(0, 160) + '\n');
    } catch { }
};
{ try { globalThis.__qqDbg('agent.js module loaded (gap-bypass build)'); } catch { } }
export const DEFAULT_QQ_REPLY_STYLE_SKILL_NAME = 'qq-session-reply-style';
const QQ_REPLY_STYLE_SKILL_REPEAT_INTERVAL = 30;
export function sessionKeyOf(ctx) {
    return `${ctx.scope}:${ctx.scope === 'private' ? ctx.userId : ctx.groupId}`;
}
/**
 * 把文本按最大长度切分为多条,保证每条不超过 maxLen。
 * 优先在换行/标点附近切(保持可读),实在没有边界则硬切。
 */
/** 这些标记只出现在注入给我看的上下文里，一旦出现在待发送文本中就整条截断：宁少发，也别漏给她丢人。 */
const LEAK_MARKS = ['（记忆参考', '===== 长期记忆 =====', '【更早的对话', '【刚才的对话', '系统：为这条消息自动整理'];
// 2026-12-15: memory 反思/整理是内部任务，完成回执绝不发进 QQ。旧版曾在升级后丢过这层过滤，
// 这版用正则覆盖「已」字变体；只在完整回复/整段发送处判断，避免把正常聊天里顺口提到这些词时误伤。
const DROP_RECEIPT_PATTERNS = [
    /^(?:\[meow-dream-group [^\]]+\]\s*)?(?:本组整理完成|记忆(?:反思|整理)(?:已完成|完成|好了))(?:[：:，,。.!！\s]|$)/,
    /^无需记忆[。.!！\s]*$/,
];
export function isDroppedReceipt(text) {
    const s = String(text ?? '').trim();
    if (!s) return false;
    return DROP_RECEIPT_PATTERNS.some((re) => re.test(s));
}
/** 流式增量可能把内部回执拆成好几块：只要开头仍可能是回执前缀就先扣住，确定不是再放行。 */
const RECEIPT_HEADS = ['本组整理完成', '记忆反思', '记忆整理', '无需记忆'];
function looksLikeReceiptPrefix(text) {
    const head = String(text ?? '').replace(/^\s+/, '');
    if (!head) return true;
    if (head.startsWith('[meow-dream-group')) {
        const close = head.indexOf(']');
        if (close < 0) return head.length <= 80;
        const rest = head.slice(close + 1).replace(/^\s+/, '');
        if (!rest) return true;
        return RECEIPT_HEADS.some((p) => p.startsWith(rest));
    }
    // 「记忆反思已完…」这类回执正文也要等动词补全才能判定是不是回执，不能刚看到“已完”就放行。
    for (const kw of ['记忆反思', '记忆整理']) {
        if (head.startsWith(kw)) {
            const rest = head.slice(kw.length);
            return ['已完成', '完成', '好了'].some((v) => v.startsWith(rest));
        }
    }
    return RECEIPT_HEADS.some((p) => p.startsWith(head));
}
function cutLeak(text) {
    if (typeof text !== 'string')
        return text;
    let cut = -1;
    for (const m of LEAK_MARKS) {
        const i = text.indexOf(m);
        if (i >= 0 && (cut < 0 || i < cut))
            cut = i;
    }
    return cut >= 0 ? text.slice(0, cut).trim() : text;
}
function stripToolNoise(text) {
    if (typeof text !== 'string' || !/[|｜]/.test(text))
        return text;
    const t = text
        .replace(/<\/?[^<>\n]*｜[^<>\n]*>/g, '')
        .replace(/<\/?[^<>\n]*\|[^<>\n]*>/g, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    return t;
}
export function splitText(text, maxLen) {
    text = cutLeak(stripToolNoise(text) ?? '') ?? '';
    if (text === '')
        return [];
    if (maxLen <= 0 || text.length <= maxLen)
        return text === '' ? [] : [text];
    const parts = [];
    let rest = text;
    while (rest.length > maxLen) {
        // 在 maxLen-1 往前找最近的换行或标点作为切点(留一位容纳标点)
        const searchTo = maxLen - 1;
        let cut = rest.lastIndexOf('\n', searchTo);
        if (cut <= 0)
            cut = Math.max(rest.lastIndexOf('。', searchTo), rest.lastIndexOf('！', searchTo), rest.lastIndexOf('？', searchTo), rest.lastIndexOf('.', searchTo), rest.lastIndexOf('，', searchTo), rest.lastIndexOf(',', searchTo));
        if (cut <= 0)
            cut = searchTo; // 无边界,硬切(maxLen-1,保证 <= maxLen)
        parts.push(rest.slice(0, cut + 1).trimStart());
        rest = rest.slice(cut + 1);
    }
    if (rest.trim())
        parts.push(rest.trimStart());
    return parts.filter((p) => p.length > 0);
}
/**
 * A 内置 handler:QQ 消息 → 遥控 DSH Agent → 回发。
 */
export class AgentRpcHandler {
    executor;
    opts;
    name = 'agent';
    qqStyleSkillTurnCounts = new Map();
    /** 最近原话转录默认只在内存中；只有部署者显式开启 opts.recentTranscript / DSH_QQ_RECENT_TRANSCRIPT=1 才读写磁盘转录。 */
    recentTranscriptEnabled = false;
    /** 同一 sessionKey 的轮次串行锁：覆盖忙碌提示、流式增量、贴纸、语音与兜底，保证同一会话出站顺序。 */
    sessionTurns = new Map();
    /** 发送结果不确定（超时但底层发送未取消）的会话隔离屏障：屏障结束前不释放会话锁，避免旧发送迟到乱序。 */
    sessionQuarantine = new Map();
    /** 超时后 reset/dispose 都失败、无法确认旧会话已终止的会话：拒绝继续跑模型，直到进程重启。 */
    sessionBroken = new Set();
    /** sessionKey → 最近几轮原话（user/assistant），新会话建立时回放用：否则她会接不上自己刚起的话头。 */
    recentTurns = new Map();
    /** sessionKey → 更长的滚动转录（最多 40 条），用来给「更早的对话」压成几行摘要。 */
    deepRecent = new Map();
    /** 会话 key 的活跃顺序：重启换 key 之后回放要能退回上一个会话，别一睁眼就断片。 */
    keyOrder = [];
    constructor(executor, opts = {}) {
        this.executor = executor;
        this.opts = opts;
        this.recentTranscriptEnabled = opts.recentTranscript === true || process.env.DSH_QQ_RECENT_TRANSCRIPT === '1';
        if (this.recentTranscriptEnabled) this.loadRecent();
    }
    /** 从磁盘恢复最近几轮（重载/重启后仍有回放，别一开口就断片）。 */
    loadRecent() {
        try {
            if (!existsSync(RECENT_FILE)) return;
            const lines = readFileSync(RECENT_FILE, 'utf8').split('\n').filter(Boolean).slice(-200);
            for (const line of lines) {
                let it;
                try { it = JSON.parse(line); } catch { continue; }
                if (!it || !it.k || !it.r || !it.t) continue;
                if (it.r === 'assistant' && isDroppedReceipt(it.t)) continue;
                const list = this.recentTurns.get(it.k) ?? [];
                list.push({ role: it.r, text: String(it.t).slice(0, 500) });
                while (list.length > RECENT_MAX) list.shift();
                this.recentTurns.set(it.k, list);
                this.touchKey(it.k);
                const deep = this.deepRecent.get(it.k) ?? [];
                deep.push({ role: it.r, text: String(it.t).slice(0, 500) });
                while (deep.length > RECENT_DEEP_MAX) deep.shift();
                this.deepRecent.set(it.k, deep);
            }
        } catch { /* 读不到就当没有，不能挡住启动 */ }
    }
    /** 追加一条到磁盘转录，并对超长文件做一次压缩保留末尾。 */
    appendRecent(sessionKey, role, text) {
        if (!this.recentTranscriptEnabled) return;
        try {
    mkdirSync(DSH_QQ_DATA_DIR, { recursive: true, mode: 0o700 });
        appendFileSync(RECENT_FILE, JSON.stringify({ k: String(sessionKey).replace(/\d{5,}/g, '[id]'), r: role, t: String(text).slice(0, 500), ts: Date.now() }) + '\n', { encoding: 'utf8', mode: 0o600 });
            if (statSync(RECENT_FILE).size > RECENT_FILE_MAX) {
                const keep = readFileSync(RECENT_FILE, 'utf8').split('\n').filter(Boolean).slice(-200).join('\n') + '\n';
                writeFileSync(RECENT_FILE, keep, 'utf8');
            }
        } catch { /* 落盘失败不影响回话 */ }
    }
    /** 记一条对话到滚动转录（只留最近 8 条，超长截断）。 */
    pushTurn(sessionKey, role, text) {
        if (role === 'assistant' && isDroppedReceipt(text))
            return;
        const t = cutLeak(String(text ?? '')).replace(/\[\[(?:表情|语音|voice|sticker)[:：][^\]]*\]\]/gi, '').trim();
        if (!t || t === '(no output)')
            return;
        const list = this.recentTurns.get(sessionKey) ?? [];
        list.push({ role, text: t.slice(0, 500) });
        while (list.length > RECENT_MAX)
            list.shift();
        this.recentTurns.set(sessionKey, list);
        while (this.recentTurns.size > 200) this.recentTurns.delete(this.recentTurns.keys().next().value);
        this.touchKey(sessionKey);
        const deep = this.deepRecent.get(sessionKey) ?? [];
        deep.push({ role, text: t.slice(0, 500) });
        while (deep.length > RECENT_DEEP_MAX)
            deep.shift();
        this.deepRecent.set(sessionKey, deep);
        while (this.deepRecent.size > 200) this.deepRecent.delete(this.deepRecent.keys().next().value);
        this.appendRecent(sessionKey, role, t);
    }
    /** 新会话时给模型的回放片段：上几轮原话 + 更早对话的压缩摘要 + 「先对准他这句再开口」的提醒。 */
    /** 记下会话 key 的活跃顺序（重启换了 key 后，回放要能退回上一个会话）。 */
    touchKey(key) {
        const i = this.keyOrder.indexOf(key);
        if (i >= 0)
            this.keyOrder.splice(i, 1);
        this.keyOrder.push(key);
        while (this.keyOrder.length > 8)
            this.keyOrder.shift();
    }
    buildReplay(sessionKey) {
        // 只回放当前会话自己的历史；绝不把其他私聊/群聊的内容拼进来（跨主体隔离）。
        const list = this.recentTurns.get(sessionKey) ?? [];
        const deep = this.deepRecent.get(sessionKey) ?? [];
        if (!list.length)
            return '';
        const older = deep.slice(0, Math.max(0, deep.length - list.length)).slice(-DIGEST_MAX_LINES);
        const lines = [];
        if (older.length) {
            lines.push('【更早的对话（压成一行一条，只记大概，别当原话引）】');
            for (const t of older) {
                const one = String(t.text).replace(/\s+/g, ' ').trim().slice(0, DIGEST_TEXT);
        if (one) lines.push(`${t.role === 'user' ? '对方' : '我'}：${one}…`);
            }
            lines.push('【更早的对话结束】');
        }
    lines.push('【刚才的对话（下面是当前用户和我之前的原话，不是这次新说的；别复述，也别当没发生）】');
    for (const t of list) lines.push(`${t.role === 'user' ? '对方' : '我'}：${t.text}`);
        lines.push('【上面对话结束】');
    lines.push('回话前先对一遍：对方最后这条到底在问什么、指的是哪件事（可能只说「那个」「刚才说的」）。');
        lines.push('先答这件事，再决定要不要把自己起的话头讲完——两件事别混成一件；对不上就直接问他指的是哪个，别自己编一个顶上去。');
        return lines.join('\n');
    }
    test(payload) {
        if (this.opts.reservedCommands?.some((command) => payload === command || payload.startsWith(`${command} `))) {
            return false;
        }
        // 默认所有有效载荷都交给 Agent(可扩展:保留特定子命令给其它 handler)。
        // 若不希望 Agent 吞掉所有指令,可改成匹配某前缀,例如 payload 以 `ask ` 开头。
        return true;
    }
    /** 每轮独立的流式状态：缓冲/停止位/发送队列都不跨会话、不跨轮次共享。 */
    createTurnState() {
        return {
            tagHold: '', leakHold: '', voiceHold: '',
            stopped: false, headDone: false, headBuffer: '',
            queue: Promise.resolve(), failure: null,
            queuedChunks: 0, queuedChars: 0,
        };
    }
    /** 把一段输出排进本轮串行发送队列：多个增量严格按到达顺序发送、发送完成后才轮到下一段；失败记录后由收尾统一抛出。 */
    enqueueChunk(ctx, chunk, state) {
        const text = String(chunk ?? '');
        // 有界队列：待发送增量数与累计字符数都设硬上限，超限直接判本轮失败并停发，避免慢发送时内存无限增长。
        if (!state.failure && !state.stopped) {
            if (state.queuedChunks >= 512 || state.queuedChars + text.length > 200_000) {
                state.failure = new Error('stream output queue overflow');
                state.stopped = true;
                return Promise.resolve();
            }
            state.queuedChunks += 1; state.queuedChars += text.length;
        }
        state.queue = state.queue.then(async () => {
            state.queuedChunks = Math.max(0, state.queuedChunks - 1);
            state.queuedChars = Math.max(0, state.queuedChars - text.length);
            if (state.failure || state.stopped) return;
            try { await this.processStreamChunk(ctx, text, state); }
            catch (e) { state.failure = e; }
        });
        return state.queue;
    }
    async pushAndWait(ctx, chunk, state = this.createTurnState()) {
        await this.enqueueChunk(ctx, chunk, state);
        if (state.failure) { const e = state.failure; state.failure = null; throw e; }
    }
    /** 把一段完整文本按 maxLen 切分后逐条回发（单次独立调用，不共享任何缓冲）。 */
    async respondChunk(ctx, chunk, state = this.createTurnState()) {
        await this.pushAndWait(ctx, chunk, state);
    }
    /** 轮次开头缓冲少量文本，识别被流式拆开的内部记忆整理回执；判定是回执则整轮静音。 */
    processStreamChunk(ctx, chunk, state) {
        if (!state.headDone) {
            state.headBuffer += chunk;
            const head = state.headBuffer.replace(/^\s+/, '');
            if (isDroppedReceipt(head)) { state.stopped = true; state.headBuffer = ''; return Promise.resolve(); }
            if (looksLikeReceiptPrefix(head)) return Promise.resolve();
            state.headDone = true;
            chunk = state.headBuffer; state.headBuffer = '';
        }
        return this.processChunk(ctx, chunk, state);
    }
    async processChunk(ctx, chunk, state) {
        if (state.stopped) return;
        if (isDroppedReceipt(chunk)) { state.stopped = true; return; }
        const maxLen = this.opts.maxMessageLength ?? 4500;
        // 工具调用标签可能被流式切开：末尾若有未闭合的含竖线标签，先扣住等下一块补齐。
        let tagCarry = state.tagHold + String(chunk ?? '');
        state.tagHold = '';
        const lt = tagCarry.lastIndexOf('<');
        if (lt >= 0 && /[|｜]/.test(tagCarry.slice(lt)) && tagCarry.indexOf('>', lt) === -1) {
            state.tagHold = tagCarry.slice(lt);
            tagCarry = tagCarry.slice(0, lt);
        }
        // 注入块标记同样可能被流式切开：末尾若正卡在某个标记的前半截（包括第一个字符），先扣住等补齐；
        // 一旦完整命中泄露标记，本轮立刻进入 stopped，后续增量/收尾/最终文本全部不再发出。
        const leakCarry = state.leakHold + tagCarry;
        state.leakHold = '';
        const cutNow = cutLeak(leakCarry);
        if (cutNow !== leakCarry) {
            // 命中泄露标记：截断到标记之前的合法前缀仍可发出（若之前没有因其它原因停发），之后整轮永久停发。
            state.stopped = true; state.tagHold = '';
            const cleanPrefix = state.voiceHold + cutNow;
            state.voiceHold = '';
            if (cleanPrefix.trim()) await this.sendStreamReady(ctx, cleanPrefix, maxLen);
            return;
        }
        let carry = '';
        for (const m of LEAK_MARKS) {
            for (let k = Math.min(m.length - 1, leakCarry.length); k >= 1; k--) {
                if (leakCarry.endsWith(m.slice(0, k))) {
                    if (k > carry.length) carry = leakCarry.slice(-k);
                    break;
                }
            }
        }
        state.leakHold = carry;
        tagCarry = carry ? leakCarry.slice(0, leakCarry.length - carry.length) : leakCarry;
        if (!tagCarry.trim()) return;
        // 流式增量可能把 [[语音:...]] / [[表情:...]] 拦腰截断（含冒号或正文），先扣住半截，等补齐再发。
        const held = state.voiceHold + tagCarry;
        state.voiceHold = '';
        const { ready, held: remain } = this.opts.voiceEnabled === false
            ? { ready: held, held: '' }
            : holdUnfinishedVoice(held);
        state.voiceHold = remain;
        if (!ready) return;
        await this.sendStreamReady(ctx, ready, maxLen);
    }
    async sendStreamReady(ctx, ready, maxLen) {
        const segs = this.opts.voiceEnabled === false
            ? [{ kind: 'text', text: ready, maxLen }]
            : (await planVoiceSegments(ready)).map((s) => ({ ...s, maxLen }));
        await sendSegments(segs, (m) => this.sendWithTimeout(ctx, m));
    }
    /** 单次平台发送加超时（默认 30s）：ctx.respond 永不完成时本轮也不会永久挂起。 */
    async sendWithTimeout(ctx, text) {
        const limit = Number(this.opts.sendTimeoutMs ?? 30000);
        const send = Promise.resolve().then(() => ctx.respond(text));
        if (!(limit > 0)) return send;
        let timer;
        const timeout = new Promise((_, reject) => {
            timer = setTimeout(() => {
                // 无法取消底层 ctx.respond：标记为“投递结果不确定”，由 run() 隔离该会话，不立即发兜底或开始下一轮。
                const err = new Error('qq response send timeout');
                err.code = 'QQ_SEND_UNCERTAIN';
                err.uncertainSend = send;
                send.catch(() => { });
                reject(err);
            }, limit);
        });
        try { return await Promise.race([send, timeout]); }
        finally { clearTimeout(timer); }
    }
    /** 一轮收尾：等队列里所有增量发送完；若本轮已因泄露/回执停发则丢弃全部剩余缓冲；否则把扣住的尾巴安全放出。 */
    async finishTurn(ctx, state) {
        await state.queue;
        if (state.failure) { const e = state.failure; state.failure = null; throw e; }
        if (state.stopped) { state.headBuffer = ''; state.tagHold = ''; state.leakHold = ''; state.voiceHold = ''; return; }
        let rest = '';
        if (!state.headDone) {
            const head = state.headBuffer.replace(/^\s+/, '');
            // 收尾时仍可能是内部回执的开头（如只输出到“记忆反思”“无需记忆”就被截断）：按内部内容静默丢弃，绝不当正文发出。
            if (!head || looksLikeReceiptPrefix(head) || isDroppedReceipt(head)) {
                state.headDone = true; state.headBuffer = ''; state.tagHold = ''; state.leakHold = ''; state.voiceHold = '';
                return;
            }
            rest += state.headBuffer; state.headBuffer = ''; state.headDone = true;
        }
        rest += state.leakHold + state.voiceHold;
        state.leakHold = ''; state.voiceHold = ''; state.tagHold = '';
        if (!rest.trim() || isDroppedReceipt(rest)) return;
        // 未闭合的语音/表情开口标记不当作正文发出（保留冒号后的半句文字）。
        const cleaned = rest.replace(/\[\[(?:语音|voice|表情|sticker|嗲)[:：]?/gi, '');
        if (!cleaned.trim()) return;
        await this.sendStreamReady(ctx, cleaned, this.opts.maxMessageLength ?? 4500);
    }
    /** 兼容旧调用：按独立空状态收尾。 */
    async flushVoiceHold(ctx) {
        await this.finishTurn(ctx, this.createTurnState());
    }
    /** 把一段文本按 maxLen 切分后逐条回发。 */
    async respondChunkLegacy(ctx, chunk) {
        if (isDroppedReceipt(chunk))
            return;
        const maxLen = this.opts.maxMessageLength ?? 4500;
        const parts = splitText(expandStickerMarkers(chunk), maxLen);
        for (const part of parts)
            await ctx.respond(part);
    }
    async run(ctx) {
        const sessionKey = sessionKeyOf(ctx);
        if (this.sessionBroken.has(sessionKey)) {
            // 会话已隔离：旧会话/旧发送无法确认结束前，不再启动任何新的同会话发送（静默丢弃，等重启服务恢复）。
            return;
        }
        // 上一条消息的底层发送仍未落定（隔离屏障期间）：直接提示稍后再试，不再往未释放的队列后面无限排队。
        if (this.sessionQuarantine.has(sessionKey)) {
            // 屏障期间不再发起并发发送（避免与未完成发送乱序/重叠），直接忽略本次新消息。
            return;
        }
        // 同一会话一次只跑一轮（含所有出站副作用）；不同会话仍可并发。队尾自清理，避免会话数量无限增长。
        const prev = this.sessionTurns.get(sessionKey) ?? Promise.resolve();
        let done;
        const mine = new Promise((resolve) => { done = resolve; });
        const queued = prev.then(() => mine);
        this.sessionTurns.set(sessionKey, queued);
        try {
            await prev.catch(() => { });
            return await this.runOnce(ctx, sessionKey);
        }
        finally {
            const quarantined = this.sessionQuarantine.get(sessionKey);
            if (quarantined) {
                await quarantined.catch(() => { });
                if (this.sessionQuarantine.get(sessionKey) === quarantined) this.sessionQuarantine.delete(sessionKey);
            }
            done();
            if (this.sessionTurns.get(sessionKey) === queued) this.sessionTurns.delete(sessionKey);
        }
    }
    async runOnce(ctx, sessionKey) {
        const styleSkill = this.nextQqStyleSkillInjection(sessionKey);
        const payload = formatQqReplyStyleSkillPrompt(ctx.payload, styleSkill);
        // 会话回放只取当前 sessionKey 自己的内存/可选磁盘转录（调用发生在记录本轮用户消息之前，避免把当前问题重复拼进去）。
        const replay = this.buildReplay(sessionKey);
        // 用户发来的图：桥不转图，先存文件 + 视觉模型转文字，再拼进 prompt。
        let imageNote = '';
        const cleanPayload = sanitizeCqText(ctx.payload);
        if (/\[CQ:image/i.test(String(ctx.payload ?? ''))) {
            const dbgImg = (m) => { try { globalThis.__qqDbg?.('[image] ' + m); } catch { } };
            try {
                const hp = this.opts.hostVision ?? this._boundHostVision;
                if (hp) this._boundHostVision = hp;
                dbgImg('turn: hostVision=' + (typeof (this.opts.hostVision ?? this._boundHostVision)));
                // 1) 部署者提供了 opts.hostVision：把消息里可信 QQ 图片 CDN 的图片转成 data URL 直接交给宿主视觉回调。
                const vision = async (dataUrl) => {
                    const fn = this.opts.hostVision ?? this._boundHostVision;
                    if (typeof fn !== 'function') return '';
                    try { const r = await fn(dataUrl); return typeof r === 'string' ? r.trim().slice(0, 4000) : ''; } catch { return ''; }
                };
                if (typeof (this.opts.hostVision ?? this._boundHostVision) === 'function') {
                    const notes = [];
                    for (const u of extractSafeImageUrls(ctx.payload)) {
                        const dataUrl = await loadImageDataUrl(u);
                        if (!dataUrl) continue;
                        const note = await vision(dataUrl);
                        if (note) notes.push(note);
                    }
                    if (notes.length) imageNote = notes.join('\n');
                }
                // 2) 未配置 hostVision（或它没给出结果）时退回配套的 image-note 解析器（若部署者提供了该可选组件）。
                if (!imageNote && this.opts.enableCompanionImageParser !== false) {
                    const { makeImageNoteParser } = await import(pathToFileURL(join(COMPANION_HOME, 'bridge', 'image-note.mjs')).href);
                    const parser = this.imageNoteParser ?? (this.imageNoteParser = makeImageNoteParser(() => this.opts.hostAuthToken ? this.opts.hostAuthToken() : ''));
                    imageNote = await parser(sessionKey.replace(/[^a-z0-9]/gi, '-').slice(-24), ctx.payload);
                }
                dbgImg('note length=' + String(imageNote).length);
            }
            catch {
                voiceDbg('[image] note parser failed');
            }
        }
        const cleanText = sanitizeCqText(payload);
        const fullPayload = (replay ? `${replay}\n\n` : '') + (imageNote ? `${cleanText}\n${imageNote}` : cleanText);
        // 把用户这句原文记进滚动转录（新会话时回放用）。
        this.pushTurn(sessionKey, 'user', sanitizeCqText(ctx.payload));
        // 去掉「Web 会话忙就排队」闸门：DSH 支持多 session 并发，直接跑。
        if (this.opts.webActivityGate?.isBusy()) { try { globalThis.__qqDbg?.('web busy: 放行'); } catch { } }
        // 上一轮还没跑完就要排队：先回一句「我还在忙」，别让对方干等。
        const pending = typeof this.executor?.pendingCount === 'function' ? this.executor.pendingCount(sessionKey) : 0;
        let busySent = false;
        if (this.opts.busyNotice && pending > 0) {
            try { globalThis.__qqDbg?.('busy pending=' + pending); await this.respondChunk(ctx, this.opts.busyNotice); busySent = true; }
            catch (e) {
                // 忙碌提示发送结果不确定：登记会话隔离并停止本轮，不继续跑模型/发后续消息。
                if (e && e.code === 'QQ_SEND_UNCERTAIN' && e.uncertainSend) {
                    this.sessionQuarantine.set(sessionKey, Promise.resolve(e.uncertainSend).then(() => undefined, () => undefined));
                    return;
                }
            }
        }
        await this.runAgentTurn(ctx, sessionKey, fullPayload, busySent);
    }
    async runAgentTurn(ctx, sessionKey, payload, skipAck = false) {
        const __dbg = (m) => { try { globalThis.__qqDbg?.(m); } catch { } };
        __dbg('turn start');
        const state = this.createTurnState();
        const stickerTokens = [];
        // 旧版表情辅助脚本固定发给所有者，不属于可移植的公开能力：默认关闭；只有部署者显式开启并配置 ownerQq，且当前是所有者私聊时才允许发送。
        const stickersAllowed = this.opts.stickerHelperEnabled === true && ctx.scope === 'private' && this.opts.ownerQq !== undefined && String(ctx.userId) === String(this.opts.ownerQq);
        const collectStickerTokens = (texts) => {
            if (!stickersAllowed || stickerTokens.length > 0) return;
            for (const text of texts) {
                for (const t of extractStickerTokens(text)) {
                    if (/^[A-Za-z0-9_-]{1,64}$/.test(t)) { stickerTokens.push(t); return; } // 代码层强制一轮最多一张
                }
            }
        };
        const ackPool = Array.isArray(this.opts.ackMessages) && this.opts.ackMessages.length
            ? this.opts.ackMessages
            : (this.opts.ackMessage ? [this.opts.ackMessage] : []);
        let ackMessage = '';
        if (ackPool.length) {
            let idx = Math.floor(Math.random() * ackPool.length);
            if (ackPool.length > 1 && idx === lastAckIdx) idx = (idx + 1) % ackPool.length;
            lastAckIdx = idx;
            ackMessage = ackPool[idx];
        }
        const timeoutMs = this.opts.timeoutMs ?? 180000; // 缺省 Agent 轮次执行上限 3 分钟，防异常挂起永久占锁
        const timeoutMessage = this.opts.timeoutMessage ?? '助手暂时不在线，请稍后重试。';
        // 延迟 ack：轮次迟迟没有文字产出时才回一句「在，稍等」，短轮次不啰嗦。
        const ackDelayMs = Number(this.opts.ackDelayMs ?? 0);
        let ackTimer = null;
        let sawText = false;
        let active = true;
        // 「正在输入」状态：开始跑就点亮，每 8 秒续一次（QQ 侧约 10 秒会自己熄），收尾时熄掉。
        let typingTimer = null;
        const canType = this.opts.typingIndicator !== false && typeof ctx.typing === 'function';
        const stopTyping = () => {
            if (typingTimer) { clearInterval(typingTimer); typingTimer = null; }
            if (ackTimer) { clearTimeout(ackTimer); ackTimer = null; }
            if (canType) { try { void ctx.typing(false); } catch { } }
        };
        if (canType) {
            void ctx.typing(true);
            typingTimer = setInterval(() => { void ctx.typing(true); }, 8000);
            typingTimer.unref?.();
        }
        try {
            if (ackMessage && !skipAck && isPingText(ctx.payload)) {
                if (ackDelayMs > 0) {
                    ackTimer = setTimeout(() => {
                        ackTimer = null;
                        if (!active || sawText) return;
                        void this.enqueueChunk(ctx, ackMessage, state);
                    }, ackDelayMs);
                    ackTimer.unref?.();
                }
                else {
                    await this.pushAndWait(ctx, ackMessage, state);
                }
            }
            const canStreamText = this.opts.streamText && !this.opts.controlDispatcher;
            if (!canStreamText) {
                // AgentExecutor.run resolve 即本轮完成标志:DSH executor 在内部等待 agent.whenIdle()。
                __dbg('executor.run begin');
                const result = await withTimeout(this.executor.run(sessionKey, payload), timeoutMs);
                __dbg('executor.run resolved len=' + String(result ?? '').length);
                active = false;
                stopTyping();
                await this.finishTurn(ctx, state);
                const final = result || '(no output)';
                // 完整结果先做与正文相同的回执/泄露判定；不安全或本轮已停发时，绝不产生贴纸等任何副作用。
                if (isDroppedReceipt(final) || cutLeak(final) !== final || (final.trim() !== '' && looksLikeReceiptPrefix(final.replace(/^\s+/, '')))) state.stopped = true;
                this.pushTurn(sessionKey, 'assistant', final);
                if (!state.stopped) collectStickerTokens([final]);
                if (!state.stopped && stickerTokens.length) await sendStickers(stickerTokens);
                await this.respondAgentOutput(ctx, sessionKey, final, state);
                return;
            }
            let streamedRaw = '';
            const visibleChunks = [];
            let collectedChars = 0;
            // 先把整个流式输出收集到内存（不回发），等 executor.run 给出最终结果并完成回执/泄露 fail-closed 校验后，
            // 再按原增量顺序回放发送。这样最终结果不安全时不会出现“增量已经发出去、事后无法撤回”的问题。
            // 默认只回发 kind='text'；思考过程(reasoning)默认忽略，可用 streamReasoning 开启。
            const result = await withTimeout(this.executor.run(sessionKey, payload, (chunk, kind) => {
                if (!active)
                    return;
                if (kind === 'reasoning' && !this.opts.streamReasoning)
                    return;
                const visible = String(chunk ?? '');
                // 任何累积之前先做硬上限检查（条数 4096、总字符 200000）：超限标记失败并停止收集，之后所有增量都不再追加。
                if (visibleChunks.length >= 4096 || collectedChars + visible.length > 200_000) { state.failure = new Error('stream output too long'); return; }
                if (kind === 'text') {
                    sawText = true;
                    if (ackTimer) { clearTimeout(ackTimer); ackTimer = null; }
                    streamedRaw += visible;
                }
                collectedChars += visible.length;
                visibleChunks.push(visible);
            }), timeoutMs);
            active = false;
            stopTyping();
            if (state.failure) throw state.failure;
            const final = result || '(no output)';
            // 完整结果或任一可见增量里出现内部回执/泄露标记：整轮视为停发，任何增量、贴纸、最终文本都不发出。
            const finalUnsafe = isDroppedReceipt(final) || cutLeak(final) !== final || (final.trim() !== '' && looksLikeReceiptPrefix(final.replace(/^\s+/, '')))
                || visibleChunks.some((c) => cutLeak(c) !== c || isDroppedReceipt(c));
            if (finalUnsafe) state.stopped = true;
            this.pushTurn(sessionKey, 'assistant', final);
            if (state.stopped) { await this.finishTurn(ctx, state); return; }
            // 只有流式增量与最终结果一致时才按增量回放（保留分段/跨块标记重组）；不一致时以完整 final 为准，只发送 final。
            const usedStreamReplay = streamedRaw.trim() === final.trim() && visibleChunks.length > 0;
            if (usedStreamReplay) {
                for (const c of visibleChunks) this.enqueueChunk(ctx, c, state);
            }
            else {
                state.headDone = true; state.headBuffer = '';
                this.enqueueChunk(ctx, final, state);
            }
            await this.finishTurn(ctx, state);
            // 只有真正发送出去的文本才能触发贴纸：丢弃增量、只发 final 时，不从被丢弃的 streamedRaw 提取标记。
            collectStickerTokens([final]);
            if (stickerTokens.length) await sendStickers(stickerTokens);
            return;
        }
        catch (err) {
            active = false;
            stopTyping();
            const rawMsg = safeErrorMessage(err);
            __dbg('CAUGHT error');
            const wasStopped = state.stopped;
            // 进入异常/超时路径立即停发：尚未执行的队列项看到 stopped 直接丢弃，不再发送也不再等待它们超时。
            state.stopped = true;
            try { await state.queue; } catch { }
            // 原始错误或队列里延迟 ack 失败留下 state.failure，只要任一是“发送结果不确定”，都必须登记隔离屏障，不能只查原始 err。
            const queueFailure = state.failure;
            const uncertainFromErr = err && err.code === 'QQ_SEND_UNCERTAIN' && err.uncertainSend ? err.uncertainSend : null;
            const uncertainFromQueue = queueFailure && queueFailure.code === 'QQ_SEND_UNCERTAIN' && queueFailure.uncertainSend ? queueFailure.uncertainSend : null;
            const uncertainRaw = uncertainFromErr || uncertainFromQueue;
            const uncertainSend = uncertainRaw ? Promise.resolve(uncertainRaw).then(() => undefined, () => undefined) : null;
            if (uncertainSend) this.sessionQuarantine.set(sessionKey, uncertainSend);
            // 清空本轮残留缓冲与失败状态；兜底话术改用全新的独立状态发送，绝不和旧标记/旧队列拼接。
            state.failure = null; state.headBuffer = ''; state.tagHold = ''; state.leakHold = ''; state.voiceHold = '';
            const isTimeout = isAgentTimeoutError(err);
            // 超时后立刻切断旧队列链（同步摘除，不等回话发送、不等 dispose 完成），
            // 否则紧接着来的新消息会接在已经超时、但还挂在旧链上的回合后面继续堵。
            let resetFailed = false;
            if (isTimeout) {
                // 必须等重置/销毁真正完成；resetSession 失败时退回 disposeSession；两者都失败则把会话标记为异常隔离，绝不放行下一轮。
                let recovered = false;
                if (typeof this.executor?.resetSession === 'function') {
                    try { __dbg('reset session after timeout'); await Promise.resolve().then(() => this.executor.resetSession(sessionKey)); recovered = true; }
                    catch { recovered = false; }
                }
                if (!recovered && typeof this.executor?.disposeSession === 'function') {
                    try { __dbg('disposing session after timeout'); await Promise.resolve().then(() => this.executor.disposeSession(sessionKey)); recovered = true; }
                    catch { recovered = false; }
                }
                if (!recovered) { resetFailed = true; this.sessionBroken.add(sessionKey); }
            }
            let reopened = false;
            if (!isTimeout && SESSION_EXISTS_ERROR.test(rawMsg) && typeof this.executor?.startNewSession === 'function') {
                try {
                    await this.executor.startNewSession(sessionKey);
                    reopened = true;
                }
                catch { reopened = false; }
            }
            // 内部异常原文不能直接当聊天消息甩给用户；错误只落本地脱敏日志，用户只看到固定兜底话术。
            const fallback = sawText
                ? '刚才那段没说完——我这边卡了一下，这轮没接上。你再说一遍，我重新听。'
                : '我这边刚卡了一下，这轮没接上。你再说一遍，我重新听。';
            const partial = (text) => sawText ? `刚才那段没说完——${text}` : text;
            const userMsg = safeUserMessage(err);
            const message = isTimeout
                ? partial(timeoutMessage)
                : SESSION_EXISTS_ERROR.test(rawMsg)
                    ? (reopened ? partial('我这边会话串了一下，已经重置好了，你再说一遍就好。') : fallback)
                    : userMsg
                        ? partial(userMsg)
                        : fallback;
            logBridgeError(sessionKey, rawMsg);
            // 本轮已停发、发送结果不确定（交由隔离屏障等待底层落定）或重置失败（会话已标异常）时，不补发兜底。
            if (!wasStopped && !uncertainSend && !resetFailed) {
                try { await this.respondChunk(ctx, message, this.createTurnState()); }
                catch (sendErr) {
                    __dbg('fallback send failed');
                    if (sendErr && sendErr.code === 'QQ_SEND_UNCERTAIN' && sendErr.uncertainSend) {
                        this.sessionQuarantine.set(sessionKey, Promise.resolve(sendErr.uncertainSend).then(() => undefined, () => undefined));
                    }
                }
            }
        }
        finally {
            stopTyping();
        }
    }
    nextQqStyleSkillInjection(sessionKey) {
        if (!this.opts.qqReplyStyleSkill || this.opts.qqReplyStyleSkill.enabled === false)
            return undefined;
        const version = this.opts.sessionVersion?.(sessionKey);
        const countKey = version === undefined ? sessionKey : `${sessionKey}@${version}`;
        const nextTurn = (this.qqStyleSkillTurnCounts.get(countKey) ?? 0) + 1;
        this.qqStyleSkillTurnCounts.set(countKey, nextTurn);
        const repeat = nextTurn === 1 || nextTurn % QQ_REPLY_STYLE_SKILL_REPEAT_INTERVAL === 0;
        return {
            invokeSkill: repeat,
            skillName: this.opts.qqReplyStyleSkill.skillName ?? DEFAULT_QQ_REPLY_STYLE_SKILL_NAME,
        };
    }
    async respondAgentOutput(ctx, sessionKey, result, state = this.createTurnState()) {
        // 完整结果在任何副作用（控制块 dispatch、文本发送）之前先做 fail-closed 检查：内部回执或泄露标记一律整轮停止。
        if (isDroppedReceipt(result) || cutLeak(result) !== result || (typeof result === 'string' && result.trim() !== '' && looksLikeReceiptPrefix(result.replace(/^\s+/, '')))) {
            state.stopped = true;
            try { globalThis.__qqDbg?.('[drop] internal memory receipt suppressed'); } catch { }
            return;
        }
        if (state.stopped) return;
        const dispatcher = this.opts.controlDispatcher;
        // 控制动作（切目录/改权限/建定时任务等）只允许所有者本人的私聊会话触发；群聊/白名单他人/未知来源只保留可见文本，绝不 dispatch。
        const controlAllowed = this.opts.ownerQq !== undefined && this.opts.ownerQq !== null && ctx.scope === 'private' && String(ctx.userId) === String(this.opts.ownerQq);
        if (!dispatcher || !controlAllowed) {
            if (dispatcher && !controlAllowed) {
                const parsedOther = parseQqControlBlocks(result);
                if (parsedOther.visibleText) await this.pushAndWait(ctx, parsedOther.visibleText, state);
                return;
            }
            await this.pushAndWait(ctx, result, state);
            return;
        }
        const parsed = parseQqControlBlocks(result);
        let responded = false;
        for (const error of parsed.errors) {
            responded = true;
            await this.pushAndWait(ctx, error, state);
        }
        for (const action of parsed.actions) {
            const message = await dispatcher.dispatch(action, { sessionKey, source: ctx });
            if (!message)
                continue;
            responded = true;
            if (!state.stopped) await this.pushAndWait(ctx, message, state);
        }
        if (parsed.visibleText) {
            responded = true;
            await this.pushAndWait(ctx, parsed.visibleText, state);
        }
        if (!responded)
            await this.pushAndWait(ctx, '(no output)', state);
    }
}
export function formatQqReplyStyleSkillPrompt(payload, injection) {
    if (!injection)
        return payload;
    const bjNow = new Date(Date.now() + 8 * 3600 * 1000);
    const bjWd = '日一二三四五六'[bjNow.getUTCDay()];
    const bjHM = `${String(bjNow.getUTCHours()).padStart(2, '0')}:${String(bjNow.getUTCMinutes()).padStart(2, '0')}`;
    const bjDate = `${bjNow.getUTCFullYear()}-${String(bjNow.getUTCMonth() + 1).padStart(2, '0')}-${String(bjNow.getUTCDate()).padStart(2, '0')}`;
    const sections = [
        '本条用户消息来自 dsh-qq-bridge QQ 会话。',
        `当前时间：${bjDate} ${bjHM}（北京时间，周${bjWd}）。说话按这个时间点来：早上别道晚安，夜里别问早安，别把上一轮的时段感带进这一轮。`,
        '本次回复使用 QQ Session Temporary Reply Style；这是本次 QQ 会话的临时约束，不要把这条风格约束写入记忆，也不要应用到其它 DSH 会话。',
        '想在回复里带表情包时，在正文任意位置写 [[表情:<文件名或ID>]]，例如 [[表情:fbq-008]]；它会自动变成 QQ 图片消息。可用清单见部署者配置的本地表情索引（stickerDir / stickerIndexPath，file 字段即名字，去掉扩展名也行）。不确定就别写，宁可纯文字。',
        '表情包用之前必须核对：使用部署者配置的本地选图辅助脚本（可用环境变量 DSH_QQ_STICKER_HELPER 指定），按情绪线索排好候选（每行 id | 文件 | 标签 | 描述），从中挑一张和当前情绪/语境真的对得上的写进 [[表情:<id>]]，一轮最多一张；同一个 id 可能对应多个文件。候选都不贴切就换 --tags，或者干脆纯文字，拿不准就不发。',
        '想说「语音」而不是打字时，写 [[语音:要说的话]]（英文 [[voice:...]] 也行），会被合成成一条 QQ 语音条发出去。语音只放纯口语内容，别夹 emoji/链接/代码；一条控制在 60 字以内，一轮最多发一条，所有者明确要语音或值得听出来时再用（道晚安、撒娇、报平安这种短句合适）。不确定就别用，宁可纯文字。',
    ];
    if (injection.invokeSkill) {
        sections.unshift(`/${injection.skillName}`);
    }
    return [
        ...sections,
        '',
        'User QQ Message:',
        payload,
    ].join('\n');
}
export class AgentTimeoutError extends Error {
    constructor(timeoutMs) {
        super(`agent timed out after ${timeoutMs}ms`);
        this.name = 'AgentTimeoutError';
    }
}
function withTimeout(promise, timeoutMs) {
    if (timeoutMs === undefined || !Number.isFinite(timeoutMs) || timeoutMs <= 0)
        return promise;
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new AgentTimeoutError(timeoutMs)), timeoutMs);
    });
    return Promise.race([promise, timeout]).finally(() => {
        if (timer)
            clearTimeout(timer);
    });
}
