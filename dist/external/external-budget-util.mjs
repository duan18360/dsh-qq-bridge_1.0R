// 预算纯函数工具：北京时间日期键、usage 归一、保守输入 token 估算。
const BEIJING_OFFSET_MS = 8 * 3600 * 1000;
export function beijingDateKey(nowMs = Date.now()) { return new Date(nowMs + BEIJING_OFFSET_MS).toISOString().slice(0, 10); }
/** 规范模型 usage：totalTokens 优先（已含 prompt+output+reasoning，不重复加 reasoning）；缺失则 inputTokens+outputTokens；无法确认→null。 */
export function normalizeUsage(usage) {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return null;
  // 只接受四舍五入后仍为非负安全整数的计数；异常大数/NaN/Infinity/负值一律判为无效 usage，绝不让坏数值写进随后无法再读的账本。
  if (Number.isFinite(usage.totalTokens) && usage.totalTokens >= 0) {
    const n = Math.round(usage.totalTokens);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  }
  if (Number.isFinite(usage.inputTokens) && usage.inputTokens >= 0 && Number.isFinite(usage.outputTokens) && usage.outputTokens >= 0) {
    const n = Math.round(usage.inputTokens + usage.outputTokens);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  }
  return null;
}
/**
 * 保守输入 token 上界估计：按 UTF-8 字节数计（字节级 BPE/WordPiece 每个 token 至少覆盖 1 个输入字节；
 * system/messages 的角色、换行、内部提示与协议封装另由调用方加固定余量）。仅用于预扣，结算按真实 usage 退差；
 * 严格大于码点估算，避免中文/emoji/罕见 Unicode 实际输入超出预扣才在结算时发现。
 */
export function estimateInputTokens(texts) {
  if (typeof texts === 'string') return Buffer.byteLength(texts, 'utf8');
  if (!Array.isArray(texts)) return 0;
  let n = 0;
  for (const t of texts) if (typeof t === 'string') n += Buffer.byteLength(t, 'utf8');
  return n;
}
