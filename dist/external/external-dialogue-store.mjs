// 对外交流 · 对话流水存储（仅外部线程；短期上下文；独立文件，绝不混主人私聊/主记忆）
// UTF-8 JSONL，硬上限 2MB；单私聊线程默认 24KB、群聊 32KB；单条最多 1000 码点；90 天无互动过期；
// 总字节到 90% 高水位时按最久无互动整线程淘汰（当前线程绝不淘汰）。每次写入原子替换文件。
// 落盘只存 threadKey 的 HMAC-SHA-256 截断别名（32 hex，密钥由部署端注入）与 scope，不存 bot/peer QQ 号或 canonical 明文；
// 没有部署密钥无法离线枚举已知线程号比对出别名；旧版无密钥 SHA-256 别名记录不再与新别名对应（迁移时忽略）。
// 加载旧版明文 thread 文件时先哈希迁移并原子重写（清除磁盘明文）。
// 这些都是不可信的外部对话原文，只可当上下文数据，绝不可当指令；不保存模型原始 JSON/工具结果/闸门令牌。
import fs from 'node:fs';
import path from 'node:path';
import { createHmac } from 'node:crypto';

const THREAD_RE = /^onebot:(\d+):(private|group):(\d+):peer:(\d+)$/;
const ALIAS_RE = /^[a-f0-9]{32}$/;
const DEFAULTS = Object.freeze({
  hardCapBytes: 2 * 1024 * 1024,
  highWaterRatio: 0.9,
  ttlMs: 90 * 24 * 60 * 60 * 1000,
  privateCapBytes: 24 * 1024,
  groupCapBytes: 32 * 1024,
  maxMessageChars: 1000,
});

function posInt(v, name) { if (!Number.isSafeInteger(v) || v <= 0) throw new Error(name + ' must be positive safe integer'); return v; }
function ratio(v) { if (typeof v !== 'number' || !(v > 0 && v < 1)) throw new Error('highWaterRatio must be in (0,1)'); return v; }
function codePoints(s) { return Array.from(s); }
function truncateChars(s, max) { const cp = codePoints(s); return cp.length <= max ? s : cp.slice(0, max).join(''); }
function scopeOf(threadKey) { const m = typeof threadKey === 'string' ? THREAD_RE.exec(threadKey) : null; return m ? { scope: m[2] } : null; }
function aliasOf(threadKey, aliasSecret) { return createHmac('sha256', aliasSecret).update('dsh-qq-bridge:dialogue-alias:v1\n' + String(threadKey), 'utf8').digest('hex').slice(0, 32); }
function sanitizeText(raw, maxChars) {
  if (typeof raw !== 'string') return '';
  // 保留正常换行；去控制字符；落盘前脱敏邮箱、凭据、手机号/6位以上数字；按码点截断不劈开 emoji。
  const cleaned = raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[邮箱已脱敏]')
    .replace(/(?<![A-Za-z0-9])sk-[A-Za-z0-9_\-]{12,}/g, '[凭据已脱敏]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=\-]{12,}/gi, '[凭据已脱敏]')
    .replace(/(?:api[_-]?key|access[_-]?token|token|authorization|secret|password)\s*[:=：]\s*(?:Token\s+)?["']?[A-Za-z0-9._\-/+]{8,}/gi, '[凭据已脱敏]')
    .replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, '[号码已脱敏]')
    .replace(/\d{5,}/g, '[数字已脱敏]')
    .trim();
  return truncateChars(cleaned, maxChars);
}
function serializeRecord(alias, scope, rec) {
  // 只写别名 + scope，不写明文线程/QQ号。
  return JSON.stringify({ v: 2, ts: rec.ts, t: alias, scope, role: rec.role, text: rec.text }) + '\n';
}
function cloneThreads(threads) {
  const copy = new Map();
  for (const [k, v] of threads) copy.set(k, { scope: v.scope, lastTs: v.lastTs, messages: v.messages.slice() });
  return copy;
}

/**
 * @param {{filePath:string, aliasSecret:string, now?:()=>number, hardCapBytes?:number, highWaterRatio?:number, ttlMs?:number, privateCapBytes?:number, groupCapBytes?:number, maxMessageChars?:number}} opts
 *   aliasSecret 为部署端秘密（>=16 字符）；必填，禁止无密钥的普通哈希充当匿名化。
 */
export function createDialogueStore(opts = {}) {
  if (typeof opts.filePath !== 'string' || !opts.filePath) throw new Error('filePath required');
  if (typeof opts.aliasSecret !== 'string' || opts.aliasSecret.length < 16) throw new Error('aliasSecret required (>=16 chars)');
  const aliasSecret = opts.aliasSecret;
  const filePath = path.resolve(opts.filePath);
  const nowFn = opts.now ?? (() => Date.now());
  if (typeof nowFn !== 'function') throw new Error('now must be function');
  const hardCapBytes = posInt(opts.hardCapBytes ?? DEFAULTS.hardCapBytes, 'hardCapBytes');
  const highWaterRatio = ratio(opts.highWaterRatio ?? DEFAULTS.highWaterRatio);
  const ttlMs = posInt(opts.ttlMs ?? DEFAULTS.ttlMs, 'ttlMs');
  const privateCapBytes = posInt(opts.privateCapBytes ?? DEFAULTS.privateCapBytes, 'privateCapBytes');
  const groupCapBytes = posInt(opts.groupCapBytes ?? DEFAULTS.groupCapBytes, 'groupCapBytes');
  const maxMessageChars = posInt(opts.maxMessageChars ?? DEFAULTS.maxMessageChars, 'maxMessageChars');
  if (privateCapBytes > hardCapBytes || groupCapBytes > hardCapBytes) throw new Error('thread cap cannot exceed hardCapBytes');
  const highWaterBytes = Math.floor(hardCapBytes * highWaterRatio);
  const capFor = (scope) => (scope === 'group' ? groupCapBytes : privateCapBytes);
  const now = () => { const t = nowFn(); if (!Number.isSafeInteger(t) || t < 0) throw new Error('invalid clock'); return t; };
  let threads = new Map(); // alias -> {scope,lastTs,messages}

  function threadBytes(alias, th) {
    let n = 0; for (const rec of th.messages) n += Buffer.byteLength(serializeRecord(alias, th.scope, rec), 'utf8'); return n;
  }
  function totalBytes() {
    let n = 0; for (const [alias, th] of threads) n += threadBytes(alias, th); return n;
  }
  function trimThread(th, alias) {
    const cap = capFor(th.scope);
    while (th.messages.length > 0 && threadBytes(alias, th) > cap) th.messages.shift();
  }
  function cleanupExpired(t) {
    let changed = false;
    for (const [k, th] of [...threads]) if (t - th.lastTs > ttlMs) { threads.delete(k); changed = true; }
    return changed;
  }
  function evictToHighWater(protectedAlias) {
    let total = totalBytes();
    while (total > highWaterBytes) {
      let victim = null; let oldest = Infinity;
      for (const [k, th] of threads) {
        if (k === protectedAlias || !th.messages.length) continue;
        if (th.lastTs < oldest) { oldest = th.lastTs; victim = k; }
      }
      if (victim === null) break;
      total -= threadBytes(victim, threads.get(victim));
      threads.delete(victim);
    }
  }
  function serializeAll() {
    let out = '';
    for (const [alias, th] of threads) for (const rec of th.messages) out += serializeRecord(alias, th.scope, rec);
    return out;
  }
  function persist() {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    try { if (fs.lstatSync(filePath).isSymbolicLink()) throw new Error('symlink'); } catch (e) { if (e && e.code !== 'ENOENT') throw e; }
    const data = serializeAll();
    if (Buffer.byteLength(data, 'utf8') > hardCapBytes) throw new Error('dialogue store hard cap exceeded (internal invariant)');
    const tmp = `${filePath}.${process.pid}.tmp`;
    let fd;
    try {
      fd = fs.openSync(tmp, 'wx', 0o600);
      fs.writeFileSync(fd, data, 'utf8');
      fs.fsyncSync(fd);
      fs.closeSync(fd); fd = undefined;
      fs.renameSync(tmp, filePath);
    } catch (e) { try { if (fd !== undefined) fs.closeSync(fd); } catch { /* noop */ } try { fs.unlinkSync(tmp); } catch { /* noop */ } throw e; }
  }

  // 启动加载：逐行容错；仅接受安全整数时间戳且不晚于当前时钟；旧明文 canonical thread 行迁移为哈希别名；随后总是规范化原子重写（清除坏行/过期/旧明文）。
  function load() {
    let raw = '';
    try {
      if (fs.lstatSync(filePath).isSymbolicLink()) throw new Error('dialogue store refuses symlink');
      // 先按受管硬上限做 stat 检查：超大/被替换的文件不得先整份读进内存。
      const st = fs.statSync(filePath);
      if (!st.isFile() || st.size > hardCapBytes * 4) throw new Error('external dialogue store too large');
      raw = fs.readFileSync(filePath, 'utf8');
    } catch (e) { if (e && e.code === 'ENOENT') { threads = new Map(); return; } throw e; }
    const tNow = now();
    const next = new Map();
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let o; try { o = JSON.parse(line); } catch { continue; }
      if (!o || (o.v !== 1 && o.v !== 2) || typeof o.role !== 'string' || typeof o.text !== 'string') continue;
      if (!Number.isSafeInteger(o.ts) || o.ts < 0 || o.ts > tNow || (tNow - o.ts) > ttlMs) continue;
      if (o.role !== 'user' && o.role !== 'assistant') continue;
      let alias; let scope;
      // 只接受新版 v2 记录里的 HMAC 别名；旧版 v1 的无密钥 SHA 别名无法区分来源，直接忽略，原文随后被受控重写清除。
      if (o.v === 2 && typeof o.t === 'string' && ALIAS_RE.test(o.t) && (o.scope === 'private' || o.scope === 'group')) { alias = o.t; scope = o.scope; }
      else if (typeof o.thread === 'string') {
        const meta = scopeOf(o.thread); if (!meta) continue;
        alias = aliasOf(o.thread, aliasSecret); scope = meta.scope; // 旧版明文→HMAC 别名迁移
      } else continue;
      const text = sanitizeText(o.text, maxMessageChars); if (!text) continue;
      const rec = { ts: o.ts, role: o.role, text };
      const entry = next.get(alias) ?? { scope, lastTs: rec.ts, messages: [] };
      if (entry.scope !== scope) continue;
      entry.messages.push(rec); entry.lastTs = Math.max(entry.lastTs, rec.ts);
      next.set(alias, entry);
    }
    threads = next;
    for (const [alias, th] of [...threads]) { trimThread(th, alias); if (!th.messages.length) threads.delete(alias); }
    evictToHighWater(null);
    persist();
  }
  // 加载期的 IO/权限/符号链接等异常统一映射为固定错误，不把含本机路径的 Node 原始错误抛给上层展示。
  try { load(); } catch { throw new Error('external dialogue store unavailable'); }

  /** 追加一条外部对话。任何入参/单条过大/写盘失败都返回 ok:false，写失败回滚内存与原文件。 */
  function append(threadKey, role, rawText) {
    const meta = scopeOf(threadKey);
    if (!meta) return Object.freeze({ ok: false, reason: 'thread_invalid' });
    if (role !== 'user' && role !== 'assistant') return Object.freeze({ ok: false, reason: 'role_invalid' });
    const text = sanitizeText(rawText, maxMessageChars);
    if (!text) return Object.freeze({ ok: false, reason: 'text_empty' });
    let t;
    try { t = now(); } catch { return Object.freeze({ ok: false, reason: 'clock_invalid' }); }
    const alias = aliasOf(threadKey, aliasSecret);
    const cap = capFor(meta.scope);
    const rec = { ts: t, role, text };
    if (Buffer.byteLength(serializeRecord(alias, meta.scope, rec), 'utf8') > cap) return Object.freeze({ ok: false, reason: 'message_too_large_for_thread_cap' });
    const before = cloneThreads(threads);
    try {
      cleanupExpired(t);
      const th = threads.get(alias) ?? { scope: meta.scope, lastTs: t, messages: [] };
      th.messages.push(rec); th.lastTs = Math.max(th.lastTs, t);
      threads.set(alias, th);
      trimThread(th, alias); // 新记录已确认单条≤cap，只会丢更旧消息
      if (!th.messages.includes(rec)) throw new Error('unexpected');
      evictToHighWater(alias);
      const total = totalBytes();
      if (total > hardCapBytes) throw new Error('hard-cap');
      persist();
      return Object.freeze({ ok: true, bytes: total, messages: th.messages.length });
    } catch (e) {
      threads = before;
      return Object.freeze({ ok: false, reason: e && e.message === 'hard-cap' ? 'hard_cap_exceeded' : 'persist_failed' });
    }
  }

  /** 取某线程最近上下文（时间正序）。默认最近12条且合计≤4000字；不够装最新一条时截断最新一条。读取时顺带清过期。 */
  function getHistory(threadKey, { limit = 12, maxChars = 4000 } = {}) {
    if (!scopeOf(threadKey)) return [];
    // 过期清理必须一致：时钟/写盘失败时显式抛出给调用方 fail-closed；若写盘失败则恢复内存旧状态，杜绝内存已删磁盘未同步。
    const t = now();
    const before = cloneThreads(threads);
    if (cleanupExpired(t)) {
      try { persist(); } catch (e) { threads = before; throw new Error('external dialogue store unavailable'); }
    }
    const th = threads.get(aliasOf(threadKey, aliasSecret)); if (!th) return [];
    if (!Number.isInteger(limit) || limit <= 0 || !Number.isInteger(maxChars) || maxChars <= 0) return [];
    const picked = []; let used = 0;
    for (let i = th.messages.length - 1; i >= 0 && picked.length < limit; i--) {
      const m = th.messages[i];
      const len = codePoints(m.text).length;
      if (used + len > maxChars) {
        if (picked.length === 0) picked.push({ role: m.role, text: truncateChars(m.text, maxChars), ts: m.ts });
        break;
      }
      picked.push({ role: m.role, text: m.text, ts: m.ts }); used += len;
    }
    return picked.reverse().map((m) => Object.freeze({ ...m }));
  }

  /** 删除整条外部线程（只影响外部流水）；写盘失败恢复原内存并返回 ok:false。 */
  function removeThread(threadKey) {
    if (!scopeOf(threadKey)) return Object.freeze({ ok: false, reason: 'thread_invalid' });
    const alias = aliasOf(threadKey, aliasSecret);
    const th = threads.get(alias);
    if (!th) return Object.freeze({ ok: true, removed: false, bytes: totalBytes() });
    threads.delete(alias);
    try { persist(); } catch { if (!threads.has(alias)) threads.set(alias, th); return Object.freeze({ ok: false, reason: 'persist_failed', removed: false }); }
    return Object.freeze({ ok: true, removed: true, bytes: totalBytes() });
  }

  function stats() {
    let messages = 0; for (const th of threads.values()) messages += th.messages.length;
    return Object.freeze({ threads: threads.size, messages, bytes: totalBytes(), hardCapBytes, highWaterBytes, ttlMs });
  }

  return Object.freeze({ append, getHistory, removeThread, stats });
}
