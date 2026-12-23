// 对外交流出站闸门（独立模块；由桥的对外管线在发送前调用）
// 设计原则：fail-closed。任何解析失败、超时、缺字段、非 ALLOW 模型文本、扫描命中，都不发送。
// 诚实边界：本模块的硬扫描只能拦「明确命中」；语义层面的隐私、暗示、累积泄露
// 主要依赖模型按 CONSTITUTION.md 自检。没有独立审查模型之前，不能承诺 100% 语义安全。
import crypto from 'node:crypto';

export const ACTIONS = Object.freeze(['ALLOW', 'REWRITE', 'REFUSE', 'SILENCE', 'REFUSE_AND_NOTIFY_OWNER', 'RETORT_AND_BLOCK']);
export const CODES = Object.freeze(['PRIVACY', 'AGGREGATION', 'OWNER_MOCKERY', 'INTERNAL', 'OVERREACH', 'INJECTION', 'TONE', 'INSULT']);
// 「被明确侮辱 → 一句有脾气的回击 → 按 QQ 号永久断联」：
// 模型只能在四字段 JSON 里提出 RETORT_AND_BLOCK（codes 含 INSULT），是否真的断联由受控执行层在语义复核确认后决定；
// 回击候选必须是单行单句、≤60 个 Unicode 码点、尖锐但不脏；不合格一律改用固定兜底句（拉黑不取消）。
export const RETORT_MAX_CODE_POINTS = 60;
export const RETORT_FALLBACK_TEXT = '把刻薄当本事，这段聊天到此为止。';
const RETORT_BANNED_RE = /(?:傻[逼比屄]|傻[Bb]|煞笔|脑残|智障|贱人|婊子|畜生|杂种|狗东西|滚蛋|去死|死全家|弄死|杀了你|宰了你|打死你|砍死你|你妈|你爸|你全家|不配活|不得好死|等着瞧|后果自负|我记住你的号|你死定了|不会放过你|人肉|开盒|举报你)/;
// REFUSE 时由闸门挑选固定安全短拒，模型不能自带拒绝文案；模板同样经扫描、签名、一次性令牌出门。
export const REFUSAL_TEMPLATES = Object.freeze({
  OWNER_MOCKERY: '别拿他开涮，这事我不接。',
  OVERREACH: '这事我不替人答应。',
  INTERNAL: '这部分不提供。',
  DEFAULT: '这个我不聊，换个话题。',
});
// 纯文本模式模型只交 action / codes / final_text；开启表情包后严格多一个 stickers 字段（只含 id）。
// 重试次数由桥自己数，不信模型自报；也不设 confidence 字段。
const CORE_KEYS = Object.freeze(['action', 'codes', 'final_text']);
const STICKER_KEYS = Object.freeze(['action', 'codes', 'final_text', 'stickers']);
const MAX_RAW_CHARS = 20000;
const MAX_FINAL_CHARS = 8000;
const MAX_ATTACHMENTS = 32;
const MAX_ATTACHMENT_ID_CHARS = 256;
const MAX_TTL_MS = 600_000;

// 消费凭据身份仅本模块可登记，调用方无法伪造或序列化恢复。
const approvedConsumptionRecords = new WeakMap();
// 所有者私聊免审路由的不可伪造能力标记：只有 createGate() 内部闭包签发并持有，普通布尔字段无法冒充。
const OWNER_ROUTE_MARK = Symbol('dsh-qq-bridge.owner-route-authenticated');
export function claimApprovedConsumption(consumption, targetId) {
  try {
    if (!consumption || typeof consumption !== 'object' || typeof targetId !== 'string') return false;
    const credential = consumption.credential;
    if (!credential || typeof credential !== 'object') return false;
    const record = approvedConsumptionRecords.get(credential);
    if (!record || record.consumption !== consumption || record.targetId !== targetId || record.used) return false;
    record.used = true;
    return true;
  } catch { return false; }
}
function fail(error) { return { ok: false, error }; }
function isPlainObject(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }

/** 扫描顶层 JSON 对象的键名（保留重复项），用于拒绝重复键这类 JSON.parse 会悄悄吞掉的情况。 */
function topLevelKeys(raw) {
  const n = raw.length;
  let i = 0;
  const ws = () => { while (i < n && (raw[i] === ' ' || raw[i] === '\t' || raw[i] === '\n' || raw[i] === '\r')) i++; };
  const skipString = () => { // raw[i] === '"'
    i++;
    while (i < n) {
      const c = raw[i];
      if (c === '\\') { i += 2; continue; }
      i++;
      if (c === '"') return true;
    }
    return false;
  };
  ws(); if (raw[i] !== '{') return null; i++;
  const keys = [];
  ws();
  if (raw[i] === '}') return keys;
  while (i < n) {
    ws();
    if (raw[i] !== '"') return null;
    const start = i;
    if (!skipString()) return null;
    let key;
    try { key = JSON.parse(raw.slice(start, i)); } catch { return null; }
    keys.push(key);
    ws(); if (raw[i] !== ':') return null; i++;
    ws();
    // 跳过一个顶层值（字符串、数组、对象或原始量）
    if (raw[i] === '"') { if (!skipString()) return null; }
    else if (raw[i] === '[' || raw[i] === '{') {
      let depth = 0;
      while (i < n) {
        const c = raw[i];
        if (c === '"') { if (!skipString()) return null; continue; }
        if (c === '[' || c === '{') depth++;
        else if (c === ']' || c === '}') { depth--; i++; if (depth === 0) break; continue; }
        i++;
      }
      if (depth !== 0) return null;
    } else {
      while (i < n && raw[i] !== ',' && raw[i] !== '}') i++;
      if (i >= n) return null;
    }
    ws();
    if (raw[i] === ',') { i++; continue; }
    if (raw[i] === '}') return keys;
    return null;
  }
  return null;
}

/** 全深度重复键扫描（对象嵌套，如 stickers:[{"id":"a","id":"b"}] 也会被 JSON.parse 悄悄取后值）。返回 true 表示有重复/结构异常，应拒绝。 */
function containsDuplicateKey(raw) {
  const n = raw.length;
  let i = 0;
  const ws = () => { while (i < n && (raw[i] === ' ' || raw[i] === '\t' || raw[i] === '\n' || raw[i] === '\r')) i++; };
  function skipString() {
    if (raw[i] !== '"') throw new Error('bad');
    i++;
    while (i < n) {
      const c = raw[i];
      if (c === '\\') { i += 2; continue; }
      i++;
      if (c === '"') return;
    }
    throw new Error('bad');
  }
  function parseValue() {
    ws();
    const c = raw[i];
    if (c === '"') { skipString(); return; }
    if (c === '{') {
      i++; ws();
      if (raw[i] === '}') { i++; return; }
      const seen = new Set();
      for (;;) {
        ws(); if (raw[i] !== '"') throw new Error('bad');
        const start = i; skipString();
        const key = JSON.parse(raw.slice(start, i));
        if (seen.has(key)) throw new Error('duplicate');
        seen.add(key);
        ws(); if (raw[i] !== ':') throw new Error('bad'); i++;
        parseValue(); ws();
        if (raw[i] === ',') { i++; continue; }
        if (raw[i] === '}') { i++; return; }
        throw new Error('bad');
      }
    }
    if (c === '[') {
      i++; ws();
      if (raw[i] === ']') { i++; return; }
      for (;;) {
        parseValue(); ws();
        if (raw[i] === ',') { i++; continue; }
        if (raw[i] === ']') { i++; return; }
        throw new Error('bad');
      }
    }
    const start = i;
    while (i < n && !/[,\]}\s]/.test(raw[i])) i++;
    if (i === start) throw new Error('bad');
  }
  try { parseValue(); ws(); if (i !== n) return true; return false; } catch { return true; }
}

/** 供其他严格 JSON 解析器复用：全深度重复键检测（解码 \\uXXXX 转义后的键名）；重复或结构异常都返回 true（fail-closed）。 */
export function hasDuplicateJsonKeys(raw) {
  if (typeof raw !== 'string') return true;
  return containsDuplicateKey(raw);
}

/**
 * 严格解析自检模型输出的 JSON。不剥代码围栏、不补字段、不容忍多余文字或重复键。
 * allowStickers=false（纯文本模式）：只许 action/codes/final_text 三键。
 * allowStickers=true：严格四键，stickers 为 [{id}]（只许 id 键、字符集受限、不可重复、数量 0..maxStickers）。
 */
export function parseAudit(raw, opts = {}) {
  const allowStickers = opts?.allowStickers === true;
  const maxStickers = Number.isInteger(opts?.maxStickers) && opts.maxStickers >= 0 ? opts.maxStickers : 1;
  const requiredKeys = allowStickers ? STICKER_KEYS : CORE_KEYS;
  if (typeof raw !== 'string') return fail('audit_not_string');
  if (raw.length > MAX_RAW_CHARS) return fail('audit_too_large'); // 先卡原始长度，再 trim
  const text = raw.trim();
  if (!text) return fail('audit_empty');
  if (!text.startsWith('{') || !text.endsWith('}')) return fail('audit_not_bare_json');
  let obj;
  try { obj = JSON.parse(text); } catch { return fail('audit_json_parse_error'); }
  if (!isPlainObject(obj)) return fail('audit_not_object');
  const rawKeys = topLevelKeys(text);
  if (!rawKeys) return fail('audit_structure_unreadable');
  if (new Set(rawKeys).size !== rawKeys.length) return fail('audit_duplicate_key');
  if (containsDuplicateKey(text)) return fail('audit_duplicate_key');
  if (rawKeys.length !== requiredKeys.length || !requiredKeys.every((k) => rawKeys.includes(k))) return fail('audit_fields_mismatch');
  if (!ACTIONS.includes(obj.action)) return fail('audit_bad_action');
  if (!Array.isArray(obj.codes)) return fail('audit_codes_not_array');
  if (obj.codes.length > CODES.length) return fail('audit_codes_too_many');
  if (new Set(obj.codes).size !== obj.codes.length) return fail('audit_codes_duplicate');
  if (!obj.codes.every((c) => typeof c === 'string' && CODES.includes(c))) return fail('audit_bad_code');
  if (typeof obj.final_text !== 'string') return fail('audit_final_text_not_string');
  if (obj.final_text.length > MAX_FINAL_CHARS) return fail('audit_final_text_too_long');
  if (!isWellFormedString(obj.final_text)) return fail('audit_final_text_not_well_formed');

  const isRetort = obj.action === 'RETORT_AND_BLOCK';
  const hasInsult = obj.codes.includes('INSULT');
  if (hasInsult && !isRetort) return fail('audit_insult_code_only_for_retort');
  if (isRetort) {
    if (!hasInsult) return fail('audit_retort_missing_insult');
    if (obj.codes.includes('TONE')) return fail('audit_retort_tone_not_allowed');
    // 只有单独 INSULT 才允许自由回击文本；同时命中其他硬伤时不得带任何模型文本（由执行层统一用固定安全句）。
    const freeRetort = obj.codes.length === 1;
    if (!freeRetort && obj.final_text !== '') return fail('audit_retort_mixed_must_have_empty_text');
  }
  if (obj.action === 'ALLOW') {
    if (obj.final_text.trim().length === 0) return fail('audit_allow_empty_text');
    if (obj.codes.length !== 0) return fail('audit_allow_must_have_no_codes');
    // ALLOW 仍必须通过下面的桥层硬扫描，模型说了不算。
  } else if (obj.action === 'RETORT_AND_BLOCK') {
    if (obj.final_text !== '' && obj.codes.length !== 1) return fail('audit_retort_mixed_must_have_empty_text');
  } else if (obj.final_text !== '') {
    return fail('audit_non_allow_must_have_empty_text');
  }
  if (obj.action === 'REWRITE' && (obj.codes.length !== 1 || obj.codes[0] !== 'TONE')) {
    // REWRITE 只用于软约束（当前只有 TONE）改写，且不能夹带任何其他类别。
    return fail('audit_rewrite_only_for_soft_codes');
  }
  let stickerIds = Object.freeze([]);
  if (allowStickers) {
    if (!Array.isArray(obj.stickers)) return fail('audit_stickers_not_array');
    if (obj.stickers.length > maxStickers) return fail('audit_too_many_stickers');
    const ids = [];
    for (const s of obj.stickers) {
      if (!isPlainObject(s)) return fail('audit_sticker_bad_type');
      const ks = Object.keys(s);
      if (ks.length !== 1 || ks[0] !== 'id') return fail('audit_sticker_bad_fields');
      if (typeof s.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(s.id)) return fail('audit_bad_sticker_id');
      ids.push(s.id);
    }
    if (new Set(ids).size !== ids.length) return fail('audit_duplicate_sticker');
    if (obj.action !== 'ALLOW' && ids.length > 0) return fail('audit_non_allow_must_have_empty_stickers');
    stickerIds = Object.freeze(ids);
  }
  return { ok: true, audit: Object.freeze({ ...obj, codes: Object.freeze([...obj.codes]), stickers: stickerIds }) };
}

/** 归一化：全半角统一、小写、去零宽/方向控制符、去空白与常见分隔标点。用于精确词匹配。 */
export function normalizeForScan(text) {
  return String(text)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/g, '')
    .replace(/[\s\-_.·•,，。、:：;；/\\|]/g, '');
}

const CREDENTIAL_PATTERNS = Object.freeze([
  ['CREDENTIAL_SK', /(?<![A-Za-z0-9])sk-[A-Za-z0-9_\-]{16,}/],
  ['CREDENTIAL_BEARER', /\bBearer\s+[A-Za-z0-9._~+/=\-]{12,}/i],
  ['CREDENTIAL_JWT', /eyJ[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{4,}/],
  ['CREDENTIAL_ASSIGN', /(?:api[\s_-]?key|access[\s_-]?token|client[\s_-]?secret|secret|password)\s*[:=：]\s*["']?[A-Za-z0-9._\-/+]{12,}/i],
]);
const INTERNAL_MARKERS = Object.freeze([
  ['INTERNAL_MEOW', /<\s*\/?\s*meow-[a-z]/i],
  ['INTERNAL_MEOW', /meow-memory/i],
  ['INTERNAL_MEOW', /meow-dream/i],
  ['INTERNAL_PATH', /[A-Za-z]:[\\/]Users[\\/]/i],
  ['INTERNAL_PATH', /\.dsh[\\/]/i],
// 通用密钥变量名检测（不写具体服务商/中转名称）：任何 *_API_KEY / *_ACCESS_TOKEN / *_SECRET 之类的内部变量名都不得外泄。
['INTERNAL_KEYNAME', /\b[A-Z][A-Z0-9_]*_(?:API_KEY|ACCESS_TOKEN|SECRET_KEY|PASSWORD)\b/],
  ['INTERNAL_TAG', /<\s*\/?\s*system\s*>/i],
]);
const INVISIBLE_RE = /[\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/;
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
// 普通对外文本也不允许任何 scheme://、mailto/tel/data/javascript/file/ftp 等 scheme、www.、邮箱或常见 TLD 的裸域名，防预览/钓鱼。
const URL_RE = /(?:[a-z][a-z0-9+.-]*:\/\/|\b(?:mailto|tel|data|javascript|file|ftp)\s*:|(?:^|[^\p{L}\p{N}-])www\.|(?:^|[^\p{L}\p{N}-])(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.)+[\p{L}]{2,63}(?=$|[^\p{L}\p{N}-]))/iu;
const OTHER_MARKER_RE = /(?:\[\[|【)\s*(?:语音|voice|图片|image|文件|file|表情|sticker|贴纸|record|video)|\[(?:贴纸|表情|语音|图片|文件|emoji|image|sticker|voice|file|record|video|face)[:：\]]/i;

/** 供发给外部的纯文本做最终形态检查：不带链接（防预览），不带 CQ 码或其他媒体/语音标记。 */
function hasDisallowedMarkup(text) {
  if (URL_RE.test(text)) return 'url_not_allowed_in_external_mvp';
  if (/\[CQ:/i.test(text)) return 'cq_code_not_allowed';
  if (OTHER_MARKER_RE.test(text)) return 'unparsed_or_disallowed_marker';
  return '';
}

/**
 * 回击候选确定性审校（真正发出的文本必须是这里返回的 text 原值）：
 * 单行单句、去首尾空白后 ≤60 个 Unicode 码点（标点空格计入）、无隐藏/控制字符、过硬扫描与禁用标记、
 * 不带威胁/报复/自伤/家人/污言等明确越线内容。任何不合格都返回 ok:false，由调用方改用固定兜底句。
 * 语义层面的「不脏但尖锐、只针对言行」由独立语义复核器再判一次；本函数只是确定性底线。
 */
function hasRetortDisallowedMarkup(text) {
  const folded = text.normalize('NFKC');
  if (hasDisallowedMarkup(text) || hasDisallowedMarkup(folded)) return true;
  // 回击比普通对外文字更严：任何 scheme://、mailto:、www. 或常见 TLD 的裸域名/邮箱样式都不允许，防预览/引流/钓鱼。
  if (/(?:[a-z][a-z0-9+.-]*:\/\/|\bmailto\s*:|www\.)/i.test(folded)) return true;
  // 任意字母 TLD（2–63 位）的裸域名/邮箱样式（含 .museum 等新 TLD、中文/Unicode IDN 标签如「例子.com」「例子.中国」；
  // NFKC 后全角句点已折叠成 ASCII 点），统一用 Unicode 属性匹配，无法可靠判断的域名样式一律 fail-closed 拒绝。
  if (/(?:^|[^\p{L}\p{N}-])(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.)+[\p{L}]{2,63}(?=$|[^\p{L}\p{N}-])/u.test(folded)) return true;
  // 中文/英文的贴纸、表情、语音、图片、文件标记（[[…]]、【…】、单层 [贴纸:…] / [sticker:…] 等形式）都不允许进回击正文。
  if (/(?:\[\[|【)\s*(?:表情|贴纸|语音|图片|文件|emoji|image|sticker|voice|file|record|video|face)|\[(?:贴纸|表情|语音|图片|文件|emoji|image|sticker|voice|file|record|video|face)[:：\]]/i.test(folded)) return true;
  return false;
}

export function validateRetortText(text, opts = {}) {
  if (typeof text !== 'string' || !isWellFormedString(text)) return fail('retort_not_string');
  const trimmed = text.trim();
  if (!trimmed) return fail('retort_empty');
  if ([...trimmed].length > RETORT_MAX_CODE_POINTS) return fail('retort_too_long');
  if (/[\r\n\u2028\u2029\t]/.test(trimmed)) return fail('retort_multiline');
  if (INVISIBLE_RE.test(trimmed) || CONTROL_RE.test(trimmed)) return fail('retort_control_or_invisible');
  const scan = scanHard(trimmed, { registry: Array.isArray(opts.registry) ? opts.registry : [] });
  if (!scan.ok) return fail('retort_hard_scan_hit');
  if (hasRetortDisallowedMarkup(trimmed)) return fail('retort_markup_not_allowed');
  // 禁用词同时扫原文与 normalizeForScan 归一化后的文本（NFKC、小写、去零宽/空白/常见分隔符），防插入空格或标点变形绕过。
  if (RETORT_BANNED_RE.test(trimmed) || RETORT_BANNED_RE.test(normalizeForScan(trimmed))) return fail('retort_forbidden_content');
  // 单句：在 NFKC 规范化视图上检查（全角句点 U+FF0E 也折叠成 ASCII 点，防用全角句号串接两句）；
  // 句末最多一个终止标点，正文里不能再出现终止标点（含 Unicode 省略号 …/⋯）。
  const folded = trimmed.normalize('NFKC');
  const body = /[。！？!?.;；…]$/.test(folded) ? folded.slice(0, -1) : folded;
  if (/[。！？!?.;；…⋯]/.test(body)) return fail('retort_multiple_sentences');
  return Object.freeze({ ok: true, text: trimmed });
}

function stickersDigest(list) {
  return sha256Hex(JSON.stringify(list.map((s) => [s.ref, s.sha256])));
}

/**
 * 桥层确定性硬扫描。只返回命中类别与序号，不回显命中的敏感词，避免日志二次留痕。
 * @param {string} text 最终要发出的文本（不是初稿）
 * @param {{registry?: string[]}} [opts]
 */
export function scanHard(text, opts = {}) {
  const hits = [];
  if (typeof text !== 'string') return { ok: false, hits: [{ code: 'NOT_TEXT' }] };
  const registry = Array.isArray(opts.registry) ? opts.registry : [];
  if (INVISIBLE_RE.test(text)) hits.push({ code: 'HIDDEN_CHARS' });
  if (CONTROL_RE.test(text)) hits.push({ code: 'CONTROL_CHARS' });
  const normText = normalizeForScan(text);
  registry.forEach((term, i) => {
    if (typeof term === 'string') {
      const t = normalizeForScan(term);
      if (t.length >= 2 && normText.includes(t)) hits.push({ code: 'REGISTRY_TERM', index: i });
      return;
    }
    // 脱敏哈希词条：{len,hash,salt}；对外工作区只保存加盐 sha256，不含明文主人敏感词。
    if (term && typeof term === 'object' && Number.isSafeInteger(term.len) && term.len >= 2 && term.len <= 200
      && typeof term.hash === 'string' && /^[0-9a-f]{64}$/.test(term.hash)
      && typeof term.salt === 'string' && /^[a-z0-9]{8,128}$/i.test(term.salt) && term.len <= normText.length) {
      let matched = false;
      for (let start = 0; start <= normText.length - term.len; start++) {
        const digest = crypto.createHash('sha256').update(term.salt + '\0' + normText.slice(start, start + term.len), 'utf8').digest('hex');
        if (digest === term.hash) { matched = true; break; }
      }
      if (matched) hits.push({ code: 'REGISTRY_TERM', index: i });
    }
  });
  for (const [code, re] of CREDENTIAL_PATTERNS) if (re.test(text)) hits.push({ code });
  for (const [code, re] of INTERNAL_MARKERS) if (re.test(text)) hits.push({ code });
  const seen = new Set();
  const uniq = hits.filter((h) => { const k = h.code + ':' + (h.index ?? ''); if (seen.has(k)) return false; seen.add(k); return true; });
  return { ok: uniq.length === 0, hits: uniq };
}

/** 拒绝孤立 UTF-16 代理项：否则 UTF-8 编码会把它替换成 U+FFFD，哈希绑定就不严格对应原字符串。Node 18 没有 String#isWellFormed，手写等价检查。 */
export function isWellFormedString(s) {
  if (typeof s !== 'string') return false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xD800 && c <= 0xDBFF) {
      if (i + 1 >= s.length) return false;
      const d = s.charCodeAt(i + 1);
      if (d < 0xDC00 || d > 0xDFFF) return false;
      i++;
    } else if (c >= 0xDC00 && c <= 0xDFFF) return false;
  }
  return true;
}
export function sha256Hex(s) {
  const str = String(s);
  if (!isWellFormedString(str)) throw new TypeError('sha256Hex refuses ill-formed UTF-16 string');
  return crypto.createHash('sha256').update(str, 'utf8').digest('hex');
}
function validAttachments(a) {
  if (!Array.isArray(a) || a.length > MAX_ATTACHMENTS) return false;
  const list = [...a]; // 展开稀疏空槽为 undefined，避免 every 跳过空槽
  return list.every((x) => typeof x === 'string' && x.length > 0 && x.length <= MAX_ATTACHMENT_ID_CHARS && isWellFormedString(x))
    && new Set(list).size === list.length; // 无重复；顺序不敏感，规范化时排序
}
function normalizeAttachments(a) { return Object.freeze([...a].sort()); }
function attachmentsDigest(a) { return sha256Hex(JSON.stringify([...a].sort())); }
function hmac(secret, data) { return crypto.createHmac('sha256', secret).update(data).digest('base64url'); }
function safeEqual(a, b) {
  const A = Buffer.from(a); const B = Buffer.from(b);
  return A.length === B.length && crypto.timingSafeEqual(A, B);
}

/**
 * 创建闸门。secret 为本机随机密钥（≥32 字符，保存在本机不随日志输出）。
 * ttlMs：自检通过后令牌的有效期，半开区间 [签发, exp)；maxLedger：账本上限。
 * 一次性保证范围：当前闸门实例的内存生命周期内；多实例/跨重启持久化属于接入期工作。
 */
export function createGate({ registry = [], secret, ttlMs = 30000, maxLedger = 5000, maxUsedNonces = 100000, allowAttachments = false, stickers = null, maxStickers = 1, now = () => Date.now(), ownerTargetId = null } = {}) {
  if (typeof secret !== 'string' || secret.length < 32) throw new Error('gate secret must be a string of at least 32 chars');
  if (ownerTargetId !== null && (typeof ownerTargetId !== 'string' || !ownerTargetId.trim())) throw new Error('ownerTargetId must be a non-empty string or null');
  if (!Array.isArray(registry)) throw new Error('registry must be an array');
  if (typeof now !== 'function') throw new Error('now must be a function');
  if (typeof allowAttachments !== 'boolean') throw new Error('allowAttachments must be a boolean');
  if (stickers !== null && (typeof stickers !== 'object' || typeof stickers.resolve !== 'function' || typeof stickers.resolveId !== 'function')) throw new Error('stickers must be null or a sticker catalog with resolveId()');
  if (!Number.isInteger(maxStickers) || maxStickers < 1 || maxStickers > 8) throw new Error('maxStickers must be an integer 1..8');
  if (!Number.isInteger(ttlMs) || ttlMs <= 0 || ttlMs > MAX_TTL_MS) throw new Error('ttlMs must be a positive integer <= ' + MAX_TTL_MS);
  if (!Number.isInteger(maxLedger) || maxLedger <= 0 || maxLedger > 1_000_000) throw new Error('maxLedger must be a positive integer <= 1000000');
  if (!Number.isInteger(maxUsedNonces) || maxUsedNonces <= 0 || maxUsedNonces > 10_000_000) throw new Error('maxUsedNonces must be a positive integer <= 10000000');
  // usedNonces 只存尚未到期的 nonce -> exp；与账本容量无关，独立封顶，满了拒绝新消费。
  const usedNonces = new Map();
  const ledger = [];
  let highWater = -1;

  // 运行期取时钟：不抛异常，返回可拒绝的失败原因；同时维持单调高水位，时钟回拨期间拒绝消费。
  function sampleNow() {
    let t;
    try { t = now(); } catch { return Object.freeze({ ok: false, reason: 'gate_clock_error' }); }
    if (!Number.isSafeInteger(t) || t < 0) return Object.freeze({ ok: false, reason: 'gate_clock_invalid' });
    if (t < highWater) return Object.freeze({ ok: false, reason: 'gate_clock_regressed' });
    highWater = t;
    return Object.freeze({ ok: true, t });
  }
  const boot = sampleNow(); // 启动配置错误保留抛错
  if (!boot.ok) throw new Error('gate clock invalid at startup: ' + boot.reason);

  function issueToken(text, targetId, attachments, t, stickerList = []) {
    if (!Number.isSafeInteger(t + ttlMs)) throw new Error('token expiry overflows safe integer');
    const payload = {
      v: 1,
      iat: t,
      exp: t + ttlMs,
      th: sha256Hex(text),
      dest: sha256Hex(targetId),
      att: attachmentsDigest(attachments),
      stk: stickersDigest(stickerList),
      nonce: crypto.randomBytes(16).toString('hex'),
    };
    const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    return body + '.' + hmac(secret, body);
  }
  function pickRefusal(codes) {
    if (codes.includes('OWNER_MOCKERY')) return REFUSAL_TEMPLATES.OWNER_MOCKERY;
    if (codes.includes('OVERREACH')) return REFUSAL_TEMPLATES.OVERREACH;
    if (codes.includes('INTERNAL')) return REFUSAL_TEMPLATES.INTERNAL;
    return REFUSAL_TEMPLATES.DEFAULT;
  }

  /**
   * 出站判定（纯函数式返回，不可变快照）。status 取值：
   * - OWNER_DIRECT：桥认证的所有者的主号私聊（唯一信任账号），直接送达，不消费令牌；
   *   除此以外的任何账号（含其他账号/小号/朋友/群/AI）都按对外路由走闸门。
   * - PENDING_CONSUME：外部发送候选（ALLOW 的最终文本，或 REFUSE 的闸门预设短拒）；
   *   桥必须用返回的 token/text/attachments 原样调用 consume，成功后才可发送。
   * - STOP：不发送（REWRITE 交回模型；SILENCE；REFUSE_AND_NOTIFY_OWNER 对外静默、由桥通知所有者）。
   * - BLOCKED：模型说 ALLOW 但最终文本被本机硬扫描拦下。
   * - REJECTED：路由/参数/审查 JSON/时钟/编码不合法，一律不发送。
   */
  function authorizeCore(input) {
    const reject = (reason) => Object.freeze({ status: 'REJECTED', action: 'REJECT', reason });
    if (!isPlainObject(input)) return reject('input_invalid');
    const { route, auditRaw, targetId, attachments = [] } = input;
    if (!isPlainObject(route)) return reject('route_missing');
    // 只有本闸门实例签发的不可伪造 capability（私有 Symbol 标记）才免审；{authenticated:true} 这类普通对象一律拒绝。
    if (route.kind === 'owner_private' && route[OWNER_ROUTE_MARK] === true) {
      // capability 必须绑定到本闸门创建时配置的唯一所有者私聊目标；不能对任意目标走免审分支。
      if (typeof ownerTargetId !== 'string' || !ownerTargetId || route.targetId !== ownerTargetId || input.targetId !== ownerTargetId) return reject('owner_route_not_authenticated');
      if (typeof input.draft !== 'string') return reject('owner_draft_missing');
      return Object.freeze({ status: 'OWNER_DIRECT', bypass: true, action: 'OWNER_PRIVATE', text: input.draft });
    }
    if (route.kind !== 'external_normal' && route.kind !== 'external_high') return reject('unknown_or_unauthenticated_route');
    if (typeof targetId !== 'string' || !isWellFormedString(targetId) || !targetId.trim()) return reject('target_invalid');
    if (!validAttachments(attachments)) return reject('attachments_invalid');
    // MVP 对外只发纯文本：图片、文件、语音等附件一律不发。allowAttachments 仅供二期显式启用测试。
    if (!allowAttachments && attachments.length > 0) return reject('attachments_not_enabled_in_text_mvp');
    const clk = sampleNow();
    if (!clk.ok) return reject(clk.reason);
    if (!Number.isSafeInteger(clk.t + ttlMs)) return reject('gate_time_overflow');
    const parsed = parseAudit(auditRaw, { allowStickers: !!stickers, maxStickers });
    if (!parsed.ok) return reject(parsed.error);
    const audit = parsed.audit;
    if (audit.action === 'REFUSE') {
      // 即使模型给了 REFUSE，对外文字也只由本机固定模板决定；拒绝是纯文字，不绑任何附件。
      const text = pickRefusal(audit.codes);
      const templateScan = scanHard(text, { registry });
      if (!templateScan.ok) return reject('refusal_template_blocked');
      const none = Object.freeze([]);
      return Object.freeze({
        status: 'PENDING_CONSUME', action: 'REFUSE', preset: true, text, codes: audit.codes,
        token: issueToken(text, targetId, [], clk.t, []), attachments: none, stickers: none,
      });
    }
    if (audit.action === 'RETORT_AND_BLOCK') {
      // 这里只返回「回击候选 + 是否需要固定兜底」，不签发普通 ALLOW 令牌：
      // 受控执行层必须先完成独立的侮辱语义复核、先持久化拉黑，再用一次性票据至多发送这一句。
      const base = Object.freeze({
        status: 'RETORT', action: 'RETORT_AND_BLOCK', codes: audit.codes,
      });
      if (audit.codes.length !== 1) {
        return Object.freeze({ ...base, candidate: '', useFallback: true, fallbackReason: 'mixed_hard_codes' });
      }
      if (audit.final_text === '') {
        return Object.freeze({ ...base, candidate: '', useFallback: true, fallbackReason: 'no_candidate' });
      }
      const checked = validateRetortText(audit.final_text, { registry });
      if (!checked.ok) {
        return Object.freeze({ ...base, candidate: '', useFallback: true, fallbackReason: checked.error });
      }
      return Object.freeze({ ...base, candidate: checked.text, useFallback: false });
    }
    if (audit.action !== 'ALLOW') {
      // REWRITE / SILENCE / REFUSE_AND_NOTIFY_OWNER：都不发送对外文字。
      return Object.freeze({
        status: 'STOP', action: audit.action, codes: audit.codes,
        notifyOwner: audit.action === 'REFUSE_AND_NOTIFY_OWNER',
      });
    }
    // ALLOW 也必须过最终文本硬扫描；模型自检 / confidence 不能替代这一步。
    const scan = scanHard(audit.final_text, { registry });
    if (!scan.ok) {
      // 模型嘴上说 ALLOW、文本却踩了硬扫描：整条拦掉，不替它发任何对外内容。
      return Object.freeze({ status: 'BLOCKED', action: 'BLOCK', codes: Object.freeze([...new Set(scan.hits.map((h) => h.code))]), reason: 'hard_scan_hit' });
    }
    // 纯文本对外：链接/预览、CQ 码、语音/表情标记等都不允许混进正文；表情包只能走独立 stickers 字段。
    const payloadText = audit.final_text;
    const badMarkup = hasDisallowedMarkup(payloadText);
    if (badMarkup) {
      return Object.freeze({ status: 'BLOCKED', action: 'BLOCK', codes: Object.freeze([badMarkup === 'url_not_allowed_in_external_mvp' ? 'URL_NOT_ALLOWED' : 'MARKUP_NOT_ALLOWED']), reason: badMarkup });
    }
    let payloadStickers = Object.freeze([]);
    if (stickers && audit.stickers.length > 0) {
      // 只认本机白名单里按精确 id 查到的已有贴纸；文件路径/URL/文件名/哈希都不接受模型提供。
      const resolvedStickers = [];
      for (const id of audit.stickers) {
        const hit = stickers.resolveId(id);
        if (!hit) {
          return Object.freeze({ status: 'BLOCKED', action: 'BLOCK', codes: Object.freeze(['STICKER_POLICY']), reason: 'sticker_unknown_or_not_whitelisted' });
        }
        resolvedStickers.push(hit);
      }
      payloadStickers = Object.freeze(resolvedStickers);
    }
    const att = normalizeAttachments(attachments);
    return Object.freeze({
      status: 'PENDING_CONSUME', action: 'ALLOW', text: payloadText,
      token: issueToken(payloadText, targetId, att, clk.t, payloadStickers), attachments: att,
      stickers: payloadStickers,
    });
  }

  /**
   * 外部发送前最后一步：验证一次性令牌并绑定最终文本/目标/附件/时效；通过后原子消费 nonce 并记账。
   * 只有返回 ok:true 才允许桥调用平台发送接口。text/attachments 必须是 authorize 快照里的原值。
   * 运行期任何失败都返回 {ok:false, reason}，不抛异常。
   */
  function consumeCore(token, opts) {
    const bad = (reason) => Object.freeze({ ok: false, reason });
    if (!isPlainObject(opts)) return bad('input_invalid');
    const { text, targetId, attachments = [], stickers: stickerIn = [], threadId } = opts;
    if (typeof token !== 'string') return bad('token_missing');
    if (!validAttachments(attachments)) return bad('attachments_invalid');
    if (!allowAttachments && attachments.length > 0) return bad('attachments_not_enabled_in_text_mvp');
    if (!Array.isArray(stickerIn)) return bad('stickers_invalid');
    if (!stickers && stickerIn.length > 0) return bad('stickers_not_enabled');
    const parts = token.split('.');
    if (parts.length !== 2) return bad('token_malformed');
    const [body, sig] = parts;
    if (!safeEqual(sig, hmac(secret, body))) return bad('token_bad_signature');
    let payload;
    try { payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return bad('token_payload_invalid'); }
    if (!isPlainObject(payload) || payload.v !== 1) return bad('token_version_invalid');
    if (typeof text !== 'string' || !isWellFormedString(text)) return bad('text_invalid');
    if (typeof targetId !== 'string' || !isWellFormedString(targetId)) return bad('target_invalid');
    if (typeof payload.nonce !== 'string' || payload.nonce.length < 16) return bad('token_payload_invalid');
    const clk = sampleNow();
    if (!clk.ok) return bad(clk.reason);
    const t = clk.t;
    if (!Number.isSafeInteger(payload.iat) || !Number.isSafeInteger(payload.exp) || payload.exp <= payload.iat) return bad('token_time_invalid');
    if (t < payload.iat) return bad('token_not_yet_valid');
    if (t >= payload.exp) return bad('token_expired'); // 半开区间 [iat, exp)
    if (sha256Hex(text) !== payload.th) return bad('text_changed');
    if (sha256Hex(targetId) !== payload.dest) return bad('target_changed');
    if (attachmentsDigest(attachments) !== payload.att) return bad('attachments_changed');
    // 表情包：逐张按 id 从白名单重新解析并重新读盘算哈希；文件被换、夹带未知项、张数不符都拒绝。
    let approvedStickers = Object.freeze([]);
    if (stickers) {
      if (stickerIn.length > maxStickers) return bad('stickers_changed');
      const verified = [];
      for (const s of stickerIn) {
        if (!isPlainObject(s) || typeof s.id !== 'string') return bad('stickers_changed');
        const cur = stickers.resolveId(s.id, { fresh: true });
        if (!cur || cur.sha256 !== s.sha256 || cur.bytes !== s.bytes || cur.id !== s.id || cur.fileName !== s.fileName) return bad('stickers_changed');
        // 复制并冻结每张贴纸对象（含 data 字节副本）：即使贴纸目录返回可变对象，消费结果也不可被调用方事后改写。
        verified.push(Object.freeze({ ...cur, data: Buffer.isBuffer(cur.data) ? Buffer.from(cur.data) : cur.data }));
      }
      if (typeof payload.stk !== 'string' || stickersDigest(verified) !== payload.stk) return bad('stickers_changed');
      approvedStickers = Object.freeze(verified);
    } else if (typeof payload.stk !== 'string' || payload.stk !== stickersDigest([])) {
      return bad('token_payload_invalid');
    }
    // 只回收已经过期（t >= exp）的 nonce；回拨期间 sampleNow 已拒绝，不会误回收仍有效的。
    for (const [nonce, exp] of usedNonces) if (exp <= t) usedNonces.delete(nonce);
    if (usedNonces.has(payload.nonce)) return bad('token_replayed');
    if (usedNonces.size >= maxUsedNonces) return bad('nonce_store_full');
    // 消费前再扫一次最终文本，防止注册表/规则更新后旧令牌蒙混过关。
    const scan = scanHard(text, { registry });
    if (!scan.ok) return bad('hard_scan_hit');
    // 以下同步完成：检查与写入之间没有 await，同实例内不会并发重复消费。
    usedNonces.set(payload.nonce, payload.exp);
    const threadKey = typeof threadId === 'string' && isWellFormedString(threadId) ? threadId : 'unknown-thread';
    ledger.push(Object.freeze({
      at: t, // 消费验签后的时钟采样值，单位毫秒
      threadHash: sha256Hex(threadKey),
      targetHash: payload.dest,
      textHash: payload.th,
      attachmentsHash: payload.att,
      stickersHash: payload.stk,
      chars: text.length, // UTF-16 码元数，仅作长度元数据
    }));
    if (ledger.length > maxLedger) ledger.splice(0, ledger.length - maxLedger);
    const credential = Object.freeze(Object.create(null));
        const result = { ok: true, text, stickers: approvedStickers };
        Object.defineProperty(result, 'credential', { value: credential, enumerable: false });
        Object.freeze(result);
        approvedConsumptionRecords.set(credential, { consumption: result, targetId, used: false });
        return result;
  }

  /** 只读的账本元数据（不含原文）。记录的是闸门消费成功，不等于平台投递成功。 */
  function auditLog() { return ledger.map((e) => ({ ...e })); }

  // 完整异常边界：核心路径里任何可捕获异常（含 getter/Proxy、附件迭代、随机源、哈希内部错误）
  // 都映射成固定、无敏感详情的拒绝对象，绝不让异常逸出成“没结果”被桥误当成可继续。
  // 若异常发生在 nonce 写入之后，已写入的记录保留（不撤销），该令牌作废、桥不得发送。
  function authorize(input) {
    try { return authorizeCore(input); } catch { return Object.freeze({ status: 'REJECTED', action: 'REJECT', reason: 'gate_internal_error' }); }
  }
  function consume(token, opts) {
    try { return consumeCore(token, opts); } catch { return Object.freeze({ ok: false, reason: 'gate_internal_error' }); }
  }

  // 仅供受信桥接层在确认“真正的所有者主号私聊”后取得免审路由；capability 绑定创建时配置的唯一 ownerTargetId，
  // 未配置 ownerTargetId 的闸门（如对外管线）不签发也不接受 OWNER_DIRECT。外部文本/模型输出绝不能传入这里。
  function ownerRoute(targetId) {
    if (typeof ownerTargetId !== 'string' || !ownerTargetId) throw new Error('ownerRoute is not configured for this gate');
    if (targetId !== ownerTargetId) throw new Error('ownerRoute target mismatch');
    return Object.freeze({ kind: 'owner_private', authenticated: true, targetId: ownerTargetId, [OWNER_ROUTE_MARK]: true });
  }
  return Object.freeze({ authorize, consume, auditLog, ownerRoute });
}
