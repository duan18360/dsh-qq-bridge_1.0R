// 对外交流 · 外部成长笔记存储（候选成长；独立文件；硬上限 256KB，80% 约 200KB 提示整理）
// 只存内部提炼后的心得（情形→判断→以后怎么做），不自动存外部原话、原始线程号、主人信息或任何凭据。
// 这些笔记不直接进主记忆库；外部输入永远不可信，不能靠聊天直接写入，只有内部受信反思流程调用 add()/consolidate()。
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const DEFAULTS = Object.freeze({ hardCapBytes: 256 * 1024, highWaterRatio: 0.8, maxEntryChars: 600, maxTags: 8, maxTagChars: 24 });
const SOURCE_REF_RE = /^[a-f0-9]{8,64}$/;

function posInt(v, name) { if (!Number.isSafeInteger(v) || v <= 0) throw new Error(name + ' must be positive safe integer'); return v; }
function codePoints(s) { return Array.from(s); }
function normForDedupe(text) { return text.replace(/\s+/g, ' ').trim().toLowerCase(); }
function sanitizeText(raw) { return String(raw).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim(); }
function containsSensitive(text) {
  return /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/.test(text)
    || /(?<![A-Za-z0-9])sk-[A-Za-z0-9_\-]{12,}/.test(text)
    || /\bBearer\s+[A-Za-z0-9._~+/=\-]{12,}/i.test(text)
|| /(?:api[_-]?key|access[_-]?token|token|authorization|secret|password)\s*[:=：]\s*(?:Token\s+)?["']?[A-Za-z0-9._\-/+]{8,}/i.test(text)
    || /(?<!\d)1[3-9]\d{9}(?!\d)/.test(text)
|| /\d{5,}/.test(text);
}
function cleanTags(raw, maxTags, maxTagChars) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > maxTags) return null;
  const out = [];
  for (const t of raw) {
    if (typeof t !== 'string') return null;
    const s = sanitizeText(t).replace(/^#+/, '').trim();
    if (!s || codePoints(s).length > maxTagChars || /[\r\n,，]/.test(s)) return null;
    if (!out.includes(s)) out.push(s);
  }
  return out;
}
function serializeEntry(e) {
  const o = { v: 1, id: e.id, ts: e.ts, text: e.text, tags: e.tags, status: e.status };
  if (e.confidence !== undefined) o.confidence = e.confidence;
  if (e.reviewedAt !== undefined) o.reviewedAt = e.reviewedAt;
  if (e.sourceRef !== undefined) o.sourceRef = e.sourceRef;
  return JSON.stringify(o) + '\n';
}
function totalBytes(list) { let n = 0; for (const e of list) n += Buffer.byteLength(serializeEntry(e), 'utf8'); return n; }

/**
 * @param {{filePath:string, now?:()=>number, hardCapBytes?:number, highWaterRatio?:number, maxEntryChars?:number, maxTags?:number}} opts
 */
export function createLearningStore(opts = {}) {
  if (typeof opts.filePath !== 'string' || !opts.filePath) throw new Error('filePath required');
  const filePath = path.resolve(opts.filePath);
  const nowFn = opts.now ?? (() => Date.now());
  if (typeof nowFn !== 'function') throw new Error('now must be function');
  const hardCapBytes = posInt(opts.hardCapBytes ?? DEFAULTS.hardCapBytes, 'hardCapBytes');
  const hwRatio = opts.highWaterRatio ?? DEFAULTS.highWaterRatio;
  if (typeof hwRatio !== 'number' || !(hwRatio > 0 && hwRatio < 1)) throw new Error('highWaterRatio must be in (0,1)');
  const highWaterBytes = Math.floor(hardCapBytes * hwRatio);
  const maxEntryChars = posInt(opts.maxEntryChars ?? DEFAULTS.maxEntryChars, 'maxEntryChars');
  const maxTags = posInt(opts.maxTags ?? DEFAULTS.maxTags, 'maxTags');
  const maxTagChars = posInt(opts.maxTagChars ?? DEFAULTS.maxTagChars, 'maxTagChars');
  const now = () => { const t = nowFn(); if (!Number.isSafeInteger(t) || t < 0) throw new Error('invalid clock'); return t; };
  let entries = [];

  function validateText(raw) {
    if (typeof raw !== 'string') return { ok: false, reason: 'text_invalid' };
    const text = sanitizeText(raw);
    if (!text) return { ok: false, reason: 'text_empty' };
    if (codePoints(text).length > maxEntryChars) return { ok: false, reason: 'text_too_long' };
    if (containsSensitive(text)) return { ok: false, reason: 'sensitive_content' };
    return { ok: true, text };
  }
  function validateSource(ref) {
    if (ref === undefined) return { ok: true };
    if (typeof ref !== 'string' || !SOURCE_REF_RE.test(ref)) return { ok: false, reason: 'source_ref_invalid' };
    return { ok: true };
  }
  function normalizeEntry(raw, { allowMeta = true } = {}) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'entry_invalid' };
    const vt = validateText(raw.text); if (!vt.ok) return vt;
    const tags = cleanTags(raw.tags, maxTags, maxTagChars); if (tags === null) return { ok: false, reason: 'tags_invalid' };
    for (const tag of tags) if (containsSensitive(tag)) return { ok: false, reason: 'sensitive_content' };
    const vs = validateSource(raw.sourceRef); if (!vs.ok) return vs;
    let id; let ts;
    if (allowMeta && raw.id !== undefined) { if (typeof raw.id !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(raw.id)) return { ok: false, reason: 'id_invalid' }; id = raw.id; }
    if (allowMeta && raw.ts !== undefined) { if (!Number.isSafeInteger(raw.ts) || raw.ts < 0) return { ok: false, reason: 'ts_invalid' }; ts = raw.ts; }
    let status = 'pending';
    if (allowMeta && raw.status !== undefined) {
      if (raw.status !== 'pending' && raw.status !== 'approved' && raw.status !== 'rejected') return { ok: false, reason: 'status_invalid' };
      status = raw.status;
    } else if (!allowMeta && raw.status !== undefined) return { ok: false, reason: 'status_invalid' }; // 新增只能是候选 pending
    let confidence;
    if (raw.confidence !== undefined) {
      if (typeof raw.confidence !== 'number' || !Number.isFinite(raw.confidence) || raw.confidence < 0 || raw.confidence > 1) return { ok: false, reason: 'confidence_invalid' };
      confidence = raw.confidence;
    }
    let reviewedAt;
    if (allowMeta && raw.reviewedAt !== undefined) {
      if (!Number.isSafeInteger(raw.reviewedAt) || raw.reviewedAt < 0) return { ok: false, reason: 'reviewed_at_invalid' };
      reviewedAt = raw.reviewedAt;
    }
    return { ok: true, entry: { id: id ?? randomUUID(), ts: ts ?? now(), text: vt.text, tags, status, ...(confidence === undefined ? {} : { confidence }), ...(reviewedAt === undefined ? {} : { reviewedAt }), ...(raw.sourceRef === undefined ? {} : { sourceRef: raw.sourceRef }) } };
  }
  function load() {
    let raw = '';
    try {
const lst = fs.lstatSync(filePath);
if (lst.isSymbolicLink() || !lst.isFile()) throw new Error('learning store refuses symlink');
if (lst.size > hardCapBytes * 4) throw new Error('learning store too large'); // 先做受管大小检查再读，防超大文件内存 DoS
raw = fs.readFileSync(filePath, 'utf8');
    } catch (e) { if (e && e.code === 'ENOENT') { entries = []; return; } throw e; }
    const loaded = [];
    const seenIds = new Set(); const seenTexts = new Set();
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let o; try { o = JSON.parse(line); } catch { continue; }
      if (!o || o.v !== 1) continue;
      const n = normalizeEntry(o, { allowMeta: true }); if (!n.ok) continue;
      const normText = normForDedupe(n.entry.text);
      if (seenIds.has(n.entry.id) || seenTexts.has(normText)) continue;
      seenIds.add(n.entry.id); seenTexts.add(normText);
      loaded.push(n.entry);
    }
    entries = loaded;
    // 若旧文件超硬上限（异常/手工改坏），丢最旧条目直到合规；高水位以上但未超 cap 则保留并提示整理。
    while (totalBytes(entries) > hardCapBytes && entries.length > 1) entries.shift();
    if (totalBytes(entries) > hardCapBytes) entries = [];
    // 已存在文件：无论是否丢过坏行/敏感条目/重复项，都原子重写规范化内容，确保磁盘不残留被拒原文。
    persist(entries);
  }
  // 加载期的 IO/权限/符号链接等异常统一映射为固定错误，不把含本机路径的 Node 原始错误抛给上层展示。
  try { load(); } catch { throw new Error('external learning store unavailable'); }

  function persist(list) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    try { if (fs.lstatSync(filePath).isSymbolicLink()) throw new Error('symlink'); } catch (e) { if (e && e.code !== 'ENOENT') throw e; }
    const data = list.map(serializeEntry).join('');
    if (Buffer.byteLength(data, 'utf8') > hardCapBytes) throw new Error('learning store hard cap exceeded');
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

  /**
   * 新增一条提炼后的心得。超长/空/坏标签/重复文本/非法来源引用一律拒绝不写盘。
   * 新增后字节超过 80% 高水位就返回 needs_consolidation 且不写盘（要求先整理，不静默丢已有笔记）；硬上限永不被突破。
   */
  function add({ text, tags = [], sourceRef, confidence } = {}) {
    const n = normalizeEntry({ text, tags, sourceRef, confidence }, { allowMeta: false });
    if (!n.ok) return Object.freeze({ ok: false, reason: n.reason });
    const nt = normForDedupe(n.entry.text);
    if (entries.some((e) => normForDedupe(e.text) === nt)) return Object.freeze({ ok: false, reason: 'duplicate_text' });
    let t; try { t = now(); } catch { return Object.freeze({ ok: false, reason: 'clock_invalid' }); }
    const entry = { ...n.entry, ts: t };
    const next = [...entries, entry];
    const bytes = totalBytes(next);
    if (bytes > highWaterBytes) return Object.freeze({ ok: false, reason: 'needs_consolidation', bytes: totalBytes(entries), neededForNewEntry: bytes, highWaterBytes, hardCapBytes });
    try { persist(next); } catch { return Object.freeze({ ok: false, reason: 'persist_failed' }); }
    entries = next;
    return Object.freeze({ ok: true, id: entry.id, bytes, entries: entries.length, consolidationNeeded: false, highWaterBytes, hardCapBytes });
  }

  /**
   * 内部受信反思整理：用改写/合并/删低价值后的完整条目列表原子重写。目标是压到高水位以内，给新笔记留空间。
   * 每条仍必须满足 maxEntryChars/tags/sourceRef 规则；重复文本拒绝；总字节不得超过 highWaterBytes。
   */
  function consolidate(nextEntries) {
    if (!Array.isArray(nextEntries) || nextEntries.length > 10000) return Object.freeze({ ok: false, reason: 'entries_invalid' });
    const list = []; const ids = new Set(); const texts = new Set();
    for (const raw of nextEntries) {
      const n = normalizeEntry(raw, { allowMeta: true }); if (!n.ok) return Object.freeze({ ok: false, reason: n.reason });
      if (ids.has(n.entry.id)) return Object.freeze({ ok: false, reason: 'duplicate_id' });
      const nt = normForDedupe(n.entry.text); if (texts.has(nt)) return Object.freeze({ ok: false, reason: 'duplicate_text' });
      ids.add(n.entry.id); texts.add(nt); list.push(n.entry);
    }
    const bytes = totalBytes(list);
    if (bytes > highWaterBytes) return Object.freeze({ ok: false, reason: 'over_high_water', bytes, highWaterBytes });
    try { persist(list); } catch { return Object.freeze({ ok: false, reason: 'persist_failed' }); }
    entries = list;
    return Object.freeze({ ok: true, entries: entries.length, bytes, highWaterBytes });
  }

  /** 只读副本；每次返回新对象，调用方改不动内部状态。 */
  function list() { return entries.map((e) => Object.freeze({ ...e, tags: Object.freeze([...e.tags]) })); }
  function stats() { const bytes = totalBytes(entries); return Object.freeze({ entries: entries.length, bytes, hardCapBytes, highWaterBytes, needsConsolidation: bytes >= highWaterBytes }); }

  return Object.freeze({ add, consolidate, list, stats });
}
