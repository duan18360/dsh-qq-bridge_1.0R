// 对外聊天防滥用与预算：默认限额 + 主号当天覆盖（北京时间零点失效）+ 真实 token 预扣/结算 + 滑动窗口/每日回合/全局硬停。
// 只读写对外工作区（默认 ./data/external）下的 runtime/budget-*；不存外部原文，只存线程/QQ键、时间戳、token 计数与固定原因码。
// 状态机文件：budget-state.json（单文件原子事务：滚动窗口/硬停锁/在途租约/多日账本）；budget-defaults.json；budget-overrides/YYYY-MM-DD.json。
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { loadExternalPolicy, DEFAULT_EXTERNAL_WORKSPACE } from './external-workspace.mjs';
import { normalizeUsage, estimateInputTokens, beijingDateKey } from './external-budget-util.mjs';

export { normalizeUsage, estimateInputTokens, beijingDateKey };
const DAY_MS = 86_400_000;
const BEIJING_OFFSET_MS = 8 * 3600 * 1000;
const LOCK_WAIT_MS = 2_000;
const STATE_VERSION = 1;
export const BUDGET_VERSION = 1;
export const HARD_MAX_FRIEND_TOKEN_LIMIT = 1_000_000;
export const HARD_MAX_GLOBAL_TOKEN_LIMIT = 5_000_000;
const MAX_DAYS_KEPT = 4;
const MAX_ROLLING_PEERS = 1_000;
export const DEFAULT_BUDGET = Object.freeze({
  rateLimitEnabled: true,
  rateWindowMs: 300_000,
  rateMaxReplies: 5,
  dailyReplyLimit: 20,
  dailyFriendTokenLimit: 30_000,
  dailyGlobalTokenLimit: 100_000,
  mergeSilenceMs: 1_500,
  mergeMaxWaitMs: 4_000,
  mergeMaxMessages: 5,
  mergeMaxChars: 3_000,
  maxInputChars: 1_500,
  historyMaxMessages: 8,
  historyMaxChars: 2_500,
  maxTokens: 768,
  visibleReplyMaxChars: 200,
});
const DEFAULT_FIELD_BOUNDS = {
  rateLimitEnabled: 'bool',
  rateWindowMs: [60_000, DAY_MS],
  rateMaxReplies: [1, 100],
  dailyReplyLimit: [1, 500],
  dailyFriendTokenLimit: [1, HARD_MAX_FRIEND_TOKEN_LIMIT],
  dailyGlobalTokenLimit: [1, HARD_MAX_GLOBAL_TOKEN_LIMIT],
  mergeSilenceMs: [100, 10_000],
  mergeMaxWaitMs: [500, 20_000],
  mergeMaxMessages: [1, 20],
  mergeMaxChars: [200, 6_000],
  maxInputChars: [100, 4_000],
  historyMaxMessages: [1, 32],
  historyMaxChars: [200, 16_000],
  maxTokens: [128, 4_096],
  visibleReplyMaxChars: [20, 2_000],
};
const GLOBAL_OVERRIDE_FIELDS = new Set(['rateLimitEnabled', 'rateWindowMs', 'rateMaxReplies', 'dailyReplyLimit', 'dailyFriendTokenLimit', 'dailyGlobalTokenLimit']);
const FRIEND_OVERRIDE_FIELDS = new Set(['rateLimitEnabled', 'rateWindowMs', 'rateMaxReplies', 'dailyReplyLimit', 'dailyTokenLimit']);
const DEFAULT_FIELD_NAMES = Object.keys(DEFAULT_FIELD_BOUNDS);

function frozen(o) { return Object.freeze(o); }
function sleepSync(ms) { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* noop */ } }
function cloneDefaults() { return { ...DEFAULT_BUDGET }; }
function isIntInRange(v, [min, max]) { return Number.isSafeInteger(v) && v >= min && v <= max; }
function isValidDefaultField(field, value) {
  const b = DEFAULT_FIELD_BOUNDS[field];
  if (b === 'bool') return typeof value === 'boolean';
  return isIntInRange(value, b);
}
function validateFriendPatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return { ok: false, reason: 'invalid_patch' };
  const out = {};
  for (const [k, v] of Object.entries(patch)) {
    if (!FRIEND_OVERRIDE_FIELDS.has(k)) return { ok: false, reason: 'invalid_field' };
    if (k === 'dailyTokenLimit') {
      if (v === null) { out[k] = null; continue; }
      if (!isIntInRange(v, [1, HARD_MAX_FRIEND_TOKEN_LIMIT])) return { ok: false, reason: 'out_of_range' };
      out[k] = v; continue;
    }
    if (k === 'rateLimitEnabled') { if (typeof v !== 'boolean') return { ok: false, reason: 'invalid_value' }; out[k] = v; continue; }
    if (!isValidDefaultField(k, v)) return { ok: false, reason: 'out_of_range' };
    out[k] = v;
  }
  return { ok: true, value: out };
}
function validateGlobalPatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return { ok: false, reason: 'invalid_patch' };
  const out = {};
  for (const [k, v] of Object.entries(patch)) {
    if (!GLOBAL_OVERRIDE_FIELDS.has(k)) return { ok: false, reason: 'invalid_field' };
    if (k === 'rateLimitEnabled') { if (typeof v !== 'boolean') return { ok: false, reason: 'invalid_value' }; out[k] = v; continue; }
    if (!isValidDefaultField(k, v)) return { ok: false, reason: 'out_of_range' };
    out[k] = v;
  }
  return { ok: true, value: out };
}

/**
 * @param {{root?:string, now?:()=>number, maxConcurrentCalls?:number, leaseMs?:number}} opts
 */
export function createBudgetStore({ root = DEFAULT_EXTERNAL_WORKSPACE, now = () => Date.now(), maxConcurrentCalls = 2, leaseMs = 300_000 } = {}) {
  const meta = loadExternalPolicy(root);
  const runtimeDir = path.join(meta.root, 'runtime');
  const defaultsFile = path.join(runtimeDir, 'budget-defaults.json');
  const overridesDir = path.join(runtimeDir, 'budget-overrides');
  const stateFile = path.join(runtimeDir, 'budget-state.json');
  const clockHwmFile = path.join(runtimeDir, 'budget-clock-hwm.json');
  const lockFile = path.join(runtimeDir, 'budget.lock');
  const MAX_CALLS = Number.isSafeInteger(maxConcurrentCalls) && maxConcurrentCalls > 0 ? Math.min(maxConcurrentCalls, 4) : 2;
  const LEASE_MS = Number.isSafeInteger(leaseMs) && leaseMs > 0 ? leaseMs : 300_000;
  const tickets = new WeakMap(); // 公开 ticket -> 内部不可伪造状态
  const calls = new WeakMap(); // 公开 call -> 内部状态

  function atomicWrite(file, data) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    let fd;
    try {
      fd = fs.openSync(tmp, 'wx', 0o600);
      fs.writeFileSync(fd, data, 'utf8');
      fs.fsyncSync(fd);
      fs.closeSync(fd); fd = undefined;
      fs.renameSync(tmp, file);
    } catch (e) {
      try { if (fd !== undefined) fs.closeSync(fd); } catch { /* noop */ }
      try { fs.unlinkSync(tmp); } catch { /* noop */ }
      throw e;
    }
  }
  function acquireLock() {
    fs.mkdirSync(runtimeDir, { recursive: true });
    const reapDir = path.join(runtimeDir, 'budget.lock.reap');
    // 仅回收已确认死亡 pid 的锁，且所有回收者必须先独占 reapDir（mkdir 原子）；活进程持有的锁绝不按时间抢占。
    // reapDir 自身不自动回收（仅在回收瞬间持有，极罕见崩溃时由 dsh-externalctl unlock 人工清理），避免双回收者 TOCTOU。
    const tryReclaimDead = () => {
      let gotGuard = false;
      try { fs.mkdirSync(reapDir); gotGuard = true; } catch { return; }
      try {
        const raw = fs.readFileSync(lockFile, 'utf8'); let info = null; try { info = JSON.parse(raw); } catch { info = null; }
        // 只认「正安全整数 pid + process.kill(pid,0) 明确 ESRCH」；无效/缺失 pid、EPERM 或任何其他异常一律保留锁（fail-closed）。
        const pid = info && info.pid;
        let confirmedDead = false;
        if (Number.isSafeInteger(pid) && pid > 0) {
          try { process.kill(pid, 0); confirmedDead = false; }
          catch (e) { confirmedDead = !!(e && e.code === 'ESRCH'); }
        }
        if (confirmedDead) { try { const cur = fs.readFileSync(lockFile, 'utf8'); if (cur === raw) fs.unlinkSync(lockFile); } catch { /* noop */ } }
      } catch { /* noop */ } finally { if (gotGuard) { try { fs.rmdirSync(reapDir); } catch { /* noop */ } } }
    };
    const token = randomBytes(12).toString('hex'); const start = Date.now();
    for (;;) {
      if (Date.now() - start >= LOCK_WAIT_MS) return null;
      try {
        const fd = fs.openSync(lockFile, 'wx', 0o600);
        try { fs.writeSync(fd, JSON.stringify({ v: 1, token, pid: process.pid, ts: Date.now() })); } finally { fs.closeSync(fd); }
        return token;
      } catch (e) {
        if (!e || e.code !== 'EEXIST') return null;
        tryReclaimDead();
        const remain = LOCK_WAIT_MS - (Date.now() - start);
        if (remain <= 0) return null;
        sleepSync(Math.min(15, remain));
      }
    }
  }
  function releaseLock(token) {
    try {
      const raw = fs.readFileSync(lockFile, 'utf8'); let info = null; try { info = JSON.parse(raw); } catch { info = null; }
      if (info && info.token === token) fs.unlinkSync(lockFile);
    } catch { /* noop */ }
  }
  function readJson(file) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return e && e.code === 'ENOENT' ? undefined : null; }
  }
  /**
   * 持久时间高水位（须在预算锁内调用）：墙钟低于历史高水位→拒绝（防回拨清空 rolling / 重开旧日期账本 / 切回宽松覆盖）；
   * 高水位文件缺失视为首次初始化；文件损坏/不可读写一律 fail-closed 返回 false。t>hwm 时原子推进高水位。
   */
  function clockGuardLocked(t) {
    if (!Number.isFinite(t) || t <= 0) return false;
    let hwm = null;
    try {
      const raw = fs.readFileSync(clockHwmFile, 'utf8');
      const obj = JSON.parse(raw);
      if (!obj || obj.v !== 1 || !Number.isFinite(obj.highWaterMs) || obj.highWaterMs <= 0) return false;
      hwm = obj.highWaterMs;
    } catch (e) {
      if (!(e && e.code === 'ENOENT')) return false;
    }
    if (hwm !== null && t < hwm) return false;
    if (hwm === null || t > hwm) {
      try { atomicWrite(clockHwmFile, JSON.stringify({ v: 1, highWaterMs: t }) + '\n'); } catch { return false; }
    }
    return true;
  }
  function readDefaults() {
    const out = cloneDefaults();
    const obj = readJson(defaultsFile);
    if (obj === undefined) return frozen(out); // 仅文件不存在才用内置默认
    if (!obj || typeof obj !== 'object' || Array.isArray(obj) || obj.v !== BUDGET_VERSION) throw new Error('budget_defaults_corrupt');
    for (const k of DEFAULT_FIELD_NAMES) {
      if (k in obj) {
        if (!isValidDefaultField(k, obj[k])) throw new Error('budget_defaults_corrupt');
        out[k] = obj[k];
      }
    }
    return frozen(out);
  }
  function todayKey() { return beijingDateKey(now()); }
  function overridesFileFor(dayKey) { return path.join(overridesDir, `${dayKey}.json`); }
  function readOverrides(dayKey) {
    const obj = readJson(overridesFileFor(dayKey));
    const out = { v: BUDGET_VERSION, date: dayKey, version: 0, global: {}, friends: {} };
    if (obj === undefined) return out; // 仅今日覆盖文件不存在才表示无覆盖
    if (!obj || typeof obj !== 'object' || Array.isArray(obj) || obj.v !== BUDGET_VERSION || obj.date !== dayKey
      || !Number.isSafeInteger(obj.version) || obj.version < 0) throw new Error('budget_overrides_corrupt');
    out.version = obj.version;
    if (obj.global !== undefined) {
      if (!obj.global || typeof obj.global !== 'object' || Array.isArray(obj.global)) throw new Error('budget_overrides_corrupt');
      for (const [k, v] of Object.entries(obj.global)) {
        if (!GLOBAL_OVERRIDE_FIELDS.has(k)) throw new Error('budget_overrides_corrupt');
        const checked = validateGlobalPatch({ [k]: v }); if (!checked.ok) throw new Error('budget_overrides_corrupt');
        out.global[k] = checked.value[k];
      }
    }
    if (obj.friends !== undefined) {
      if (!obj.friends || typeof obj.friends !== 'object' || Array.isArray(obj.friends)) throw new Error('budget_overrides_corrupt');
      for (const [peer, patch] of Object.entries(obj.friends)) {
        if (!/^\d{5,15}$/.test(peer)) throw new Error('budget_overrides_corrupt');
        const checked = validateFriendPatch(patch); if (!checked.ok || Object.keys(checked.value).length === 0) throw new Error('budget_overrides_corrupt');
        out.friends[peer] = checked.value;
      }
    }
    return out;
  }
  function validDayKey(k) { return typeof k === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(k); }
  function emptyDay() { return { global: { tokens: 0, calls: 0, rounds: 0, replies: 0 }, friends: {}, alerts: { limit: 100_000, w70: false, w90: false } }; }
  function emptyState() {
    return { v: STATE_VERSION, meta: { rolling: {}, hardStop: { locked: false, reason: '', since: 0, dayKey: '' }, leases: [] }, days: {} };
  }
  function normalizeState(obj) {
    // 严格校验：任何必需字段缺失/类型或范围非法/重复租约 id 一律将整份状态视为 corrupt，绝不静默归零、丢租约或解锁。
    const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
    const isCount = (v) => Number.isSafeInteger(v) && v >= 0;
    const exactKeys = (o, keys) => { const k = Object.keys(o); return k.length === keys.length && keys.every((x) => Object.prototype.hasOwnProperty.call(o, x)); };
    if (!isPlain(obj) || !exactKeys(obj, ['v', 'meta', 'days']) || obj.v !== STATE_VERSION) return null;
    const m = obj.meta; if (!isPlain(m) || !exactKeys(m, ['rolling', 'hardStop', 'leases'])) return null;
    const st = emptyState();
    if (!isPlain(m.rolling)) return null;
    for (const [peer, arr] of Object.entries(m.rolling)) {
      if (!/^\d{5,15}$/.test(peer) || !Array.isArray(arr) || arr.length > 5_000) return null;
      for (const t of arr) if (!Number.isFinite(t) || t <= 0) return null;
      st.meta.rolling[peer] = arr.slice(-1_000);
    }
    const h = m.hardStop;
    if (!isPlain(h) || !exactKeys(h, ['locked', 'reason', 'since', 'dayKey']) || typeof h.locked !== 'boolean' || typeof h.reason !== 'string' || h.reason.length > 64 || !Number.isFinite(h.since) || h.since < 0 || typeof h.dayKey !== 'string' || (h.dayKey !== '' && !validDayKey(h.dayKey))) return null;
    st.meta.hardStop = { locked: h.locked, reason: h.reason, since: h.since, dayKey: h.dayKey };
    if (!Array.isArray(m.leases) || m.leases.length > 1_000) return null;
    const leaseIds = new Set();
    for (const l of m.leases) {
      if (!isPlain(l) || !exactKeys(l, ['id', 'dayKey', 'peer', 'expiresAt']) || typeof l.id !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(l.id) || leaseIds.has(l.id) || !validDayKey(l.dayKey) || typeof l.peer !== 'string' || !/^\d{5,15}$/.test(l.peer) || !Number.isFinite(l.expiresAt) || l.expiresAt <= 0) return null;
      leaseIds.add(l.id); st.meta.leases.push({ id: l.id, dayKey: l.dayKey, peer: l.peer, expiresAt: l.expiresAt });
    }
    if (!isPlain(obj.days)) return null;
    for (const [dayKey, d] of Object.entries(obj.days)) {
      if (!validDayKey(dayKey) || !isPlain(d) || !exactKeys(d, ['global', 'friends', 'alerts'])) return null;
      const day = emptyDay();
      if (!isPlain(d.global) || !exactKeys(d.global, ['tokens', 'calls', 'rounds', 'replies'])) return null;
      for (const k of ['tokens', 'calls', 'rounds', 'replies']) { if (!isCount(d.global[k])) return null; day.global[k] = d.global[k]; }
      if (!isPlain(d.friends)) return null;
      for (const [peer, v] of Object.entries(d.friends)) {
        if (!/^\d{5,15}$/.test(peer) || !isPlain(v) || !exactKeys(v, ['tokens', 'calls', 'rounds', 'replies'])) return null;
        day.friends[peer] = {};
        for (const k of ['tokens', 'calls', 'rounds', 'replies']) { if (!isCount(v[k])) return null; day.friends[peer][k] = v[k]; }
      }
      if (!isPlain(d.alerts) || !exactKeys(d.alerts, ['limit', 'w70', 'w90']) || !Number.isSafeInteger(d.alerts.limit) || d.alerts.limit <= 0 || typeof d.alerts.w70 !== 'boolean' || typeof d.alerts.w90 !== 'boolean') return null;
      day.alerts = { limit: d.alerts.limit, w70: d.alerts.w70, w90: d.alerts.w90 };
      st.days[dayKey] = day;
    }
    return st;
  }
  /** 读状态文件：不存在→空状态；存在但 JSON/schema 损坏→corrupt（所有读写 fail-closed，绝不静默清零或解锁）。 */
  function readState() {
    let raw;
    try { raw = fs.readFileSync(stateFile, 'utf8'); } catch (e) { if (e && e.code === 'ENOENT') return { ok: true, state: emptyState() }; return { ok: false, corrupt: true }; }
    let obj; try { obj = JSON.parse(raw); } catch { return { ok: false, corrupt: true }; }
    const st = normalizeState(obj);
    if (!st) return { ok: false, corrupt: true };
    return { ok: true, state: st };
  }
  function dayOf(state, dayKey) { if (!state.days[dayKey]) state.days[dayKey] = emptyDay(); return state.days[dayKey]; }
  function pruneLeases(state) { const t = now(); state.meta.leases = state.meta.leases.filter((l) => l.expiresAt > t); }
  function pruneDays(state) { const keys = Object.keys(state.days).sort(); while (keys.length > MAX_DAYS_KEPT) { const k = keys.shift(); delete state.days[k]; } }
  // 滚动窗口只保留最近 24h；已过期/从无活动（空数组）的好友键必须清掉，地图规模设上限，避免群聊成员历史无限增长账本。
  function pruneRolling(state) {
    let t; try { t = now(); } catch { return; }
    if (!Number.isSafeInteger(t) || t < 0) return;
    const cutoff = t - 24 * 3600 * 1000;
    const live = [];
    for (const [peer, arr] of Object.entries(state.meta.rolling)) {
      if (!Array.isArray(arr) || arr.length === 0) { delete state.meta.rolling[peer]; continue; }
      const kept = arr.filter((x) => Number.isFinite(x) && x > cutoff && x <= t);
      if (kept.length === 0) { delete state.meta.rolling[peer]; continue; }
      state.meta.rolling[peer] = kept.slice(-1_000);
      live.push([peer, kept[kept.length - 1]]);
    }
    if (live.length > MAX_ROLLING_PEERS) {
      live.sort((a, b) => b[1] - a[1]);
      for (const [peer] of live.slice(MAX_ROLLING_PEERS)) delete state.meta.rolling[peer];
    }
  }
  function saveState(state) { pruneDays(state); pruneRolling(state); atomicWrite(stateFile, JSON.stringify(state) + '\n'); }
  function writeOverrides(ov) { ov.version = (ov.version || 0) + 1; atomicWrite(overridesFileFor(ov.date), JSON.stringify(ov) + '\n'); }

  /** 合并默认值 + 指定自然日全局覆盖 + 好友覆盖，返回该好友该日生效策略快照（dayKey 显式传入避免跨零点用错策略）。 */
  function effectiveFor(peer, dayKey = todayKey()) {
    if (!validDayKey(dayKey)) dayKey = todayKey();
    const d = readDefaults(); const ov = readOverrides(dayKey);
    const g = { ...d };
    for (const [k, v] of Object.entries(ov.global)) if (k in g) g[k] = v;
    const f = (ov.friends[String(peer)] || {});
    const rateLimitEnabled = 'rateLimitEnabled' in f ? f.rateLimitEnabled : g.rateLimitEnabled;
    const rateWindowMs = 'rateWindowMs' in f ? f.rateWindowMs : g.rateWindowMs;
    const rateMaxReplies = 'rateMaxReplies' in f ? f.rateMaxReplies : g.rateMaxReplies;
    const dailyReplyLimit = 'dailyReplyLimit' in f ? f.dailyReplyLimit : g.dailyReplyLimit;
    const friendTokenLimit = 'dailyTokenLimit' in f ? f.dailyTokenLimit : g.dailyFriendTokenLimit;
    return frozen({
      dayKey, rateLimitEnabled, rateWindowMs, rateMaxReplies, dailyReplyLimit,
      friendTokenLimit, globalTokenLimit: g.dailyGlobalTokenLimit,
      mergeSilenceMs: g.mergeSilenceMs, mergeMaxWaitMs: g.mergeMaxWaitMs, mergeMaxMessages: g.mergeMaxMessages, mergeMaxChars: g.mergeMaxChars,
      maxInputChars: g.maxInputChars, historyMaxMessages: g.historyMaxMessages, historyMaxChars: g.historyMaxChars,
      maxTokens: g.maxTokens, visibleReplyMaxChars: g.visibleReplyMaxChars,
    });
  }
  function globalLimitFor(dayKey) { const d = readDefaults(); const ov = readOverrides(dayKey); return ('dailyGlobalTokenLimit' in ov.global) ? ov.global.dailyGlobalTokenLimit : d.dailyGlobalTokenLimit; }
  function getValue(field) {
    const d = readDefaults(); const ov = readOverrides(todayKey()); const g = { ...d };
    for (const [k, v] of Object.entries(ov.global)) if (k in g) g[k] = v;
    return g[field];
  }
  function peerUsage(peer, dayKey = todayKey()) {
    const r = readState(); if (!r.ok) return null;
    const d = r.state.days[dayKey]; return (d && d.friends[String(peer)]) || { tokens: 0, calls: 0, rounds: 0, replies: 0 };
  }

  function setDefaults(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return frozen({ ok: false, reason: 'invalid_patch' });
    const clean = {};
    for (const [k, v] of Object.entries(patch)) {
      if (!DEFAULT_FIELD_NAMES.includes(k)) return frozen({ ok: false, reason: 'invalid_field' });
      if (!isValidDefaultField(k, v)) return frozen({ ok: false, reason: 'out_of_range' });
      clean[k] = v;
    }
    const token = acquireLock(); if (!token) return frozen({ ok: false, reason: 'lock_failed' });
    try {
      if (!clockGuardLocked(now())) return frozen({ ok: false, reason: 'clock_rolled_back' });
      const cur = readDefaults(); const next = { ...cur, ...clean };
      let changed = false; for (const k of Object.keys(clean)) if (cur[k] !== clean[k]) changed = true;
      if (changed) atomicWrite(defaultsFile, JSON.stringify({ v: BUDGET_VERSION, ...next }) + '\n');
      return frozen({ ok: true, changed, defaults: frozen(next) });
    } catch { return frozen({ ok: false, reason: 'persist_failed' }); }
    finally { releaseLock(token); }
  }
  function setOverride({ peer = null, patch } = {}) {
    const isFriend = peer !== null && peer !== undefined;
    if (isFriend && !/^\d{5,15}$/.test(String(peer))) return frozen({ ok: false, reason: 'peer_invalid' });
    const checked = isFriend ? validateFriendPatch(patch) : validateGlobalPatch(patch);
    if (!checked.ok) return frozen({ ok: false, reason: checked.reason });
    if (Object.keys(checked.value).length === 0) return frozen({ ok: false, reason: 'empty_patch' });
    const token = acquireLock(); if (!token) return frozen({ ok: false, reason: 'lock_failed' });
    try {
      if (!clockGuardLocked(now())) return frozen({ ok: false, reason: 'clock_rolled_back' });
      const dayKey = todayKey(); const ov = readOverrides(dayKey);
      if (isFriend) {
        if (!ov.friends[String(peer)] && Object.keys(ov.friends).length >= 5000) return frozen({ ok: false, reason: 'friend_limit' });
        const key = String(peer); const cur = { ...(ov.friends[key] || {}) };
        let changed = false; for (const [k, v] of Object.entries(checked.value)) { if (!(k in cur) || cur[k] !== v) { cur[k] = v; changed = true; } }
        if (changed) { ov.friends[key] = cur; writeOverrides(ov); }
        return frozen({ ok: true, changed, dayKey, override: frozen(cur) });
      }
      let changed = false; for (const [k, v] of Object.entries(checked.value)) { if (!(k in ov.global) || ov.global[k] !== v) { ov.global[k] = v; changed = true; } }
      if (changed) writeOverrides(ov);
      return frozen({ ok: true, changed, dayKey, override: frozen(ov.global) });
    } catch { return frozen({ ok: false, reason: 'persist_failed' }); }
    finally { releaseLock(token); }
  }
  function clearOverride({ peer = null, fields = null } = {}) {
    const token = acquireLock(); if (!token) return frozen({ ok: false, reason: 'lock_failed' });
    try {
      if (!clockGuardLocked(now())) return frozen({ ok: false, reason: 'clock_rolled_back' });
      const dayKey = todayKey(); const ov = readOverrides(dayKey);
      let changed = false;
      if (peer === null || peer === undefined) {
        const keys = Array.isArray(fields) ? fields : Object.keys(ov.global);
        for (const k of keys) if (k in ov.global) { delete ov.global[k]; changed = true; }
      } else {
        const key = String(peer);
        if (ov.friends[key]) {
          if (Array.isArray(fields)) { for (const k of fields) if (k in ov.friends[key]) { delete ov.friends[key][k]; changed = true; } if (Object.keys(ov.friends[key]).length === 0) delete ov.friends[key]; }
          else { delete ov.friends[key]; changed = true; }
        }
      }
      if (changed) writeOverrides(ov);
      return frozen({ ok: true, changed, dayKey });
    } catch { return frozen({ ok: false, reason: 'persist_failed' }); }
    finally { releaseLock(token); }
  }
  function clearAllOverrides() {
    const token = acquireLock(); if (!token) return frozen({ ok: false, reason: 'lock_failed' });
    try {
      if (!clockGuardLocked(now())) return frozen({ ok: false, reason: 'clock_rolled_back' });
      const dayKey = todayKey(); const ov = readOverrides(dayKey);
      const changed = Object.keys(ov.global).length > 0 || Object.keys(ov.friends).length > 0;
      if (changed) { ov.global = {}; ov.friends = {}; writeOverrides(ov); }
      return frozen({ ok: true, changed, dayKey });
    } catch { return frozen({ ok: false, reason: 'persist_failed' }); }
    finally { releaseLock(token); }
  }

  /** 准入一个回复回合；成功返回冻结 ticket（真实内部状态在 WeakMap，不可伪造/篡改）。 */
  function beginRound(peer) {
    // 写入前统一校验 peer：非法输入直接拒绝，绝不能把 day.friends['x'] 之类写进状态导致整份账本被判损坏。
    if (!/^\d{5,15}$/.test(String(peer))) return frozen({ ok: false, reason: 'peer_invalid' });
    const token = acquireLock(); if (!token) return frozen({ ok: false, reason: 'lock_failed' });
    try {
      const t = now(); if (!clockGuardLocked(t)) return frozen({ ok: false, reason: 'clock_rolled_back' });
      const loaded = readState(); if (!loaded.ok) return frozen({ ok: false, reason: 'budget_state_corrupt' });
      const state = loaded.state; const dayKey = beijingDateKey(t); const eff = effectiveFor(peer, dayKey);
      if (state.meta.hardStop.locked) return frozen({ ok: false, reason: 'global_hard_stopped', hardStop: true });
      const key = String(peer); const day = dayOf(state, dayKey);
      if (!day.friends[key] && Object.keys(day.friends).length >= 5000) return frozen({ ok: false, reason: 'friend_limit' });
      const f = day.friends[key] || { tokens: 0, calls: 0, rounds: 0, replies: 0 };
      if (f.rounds >= eff.dailyReplyLimit) return frozen({ ok: false, reason: 'friend_daily_reply_limit', limit: eff.dailyReplyLimit, used: f.rounds });
      if (eff.friendTokenLimit !== null && f.tokens >= eff.friendTokenLimit) return frozen({ ok: false, reason: 'friend_daily_token_limit', limit: eff.friendTokenLimit, used: f.tokens });
      const rolling = state.meta.rolling[key] || [];
      const cutoff = t - 24 * 3600 * 1000; const kept = rolling.filter((x) => Number.isFinite(x) && x > cutoff && x <= t);
      if (eff.rateLimitEnabled) {
        const winCutoff = t - eff.rateWindowMs; const inWin = kept.filter((x) => x > winCutoff);
        if (inWin.length >= eff.rateMaxReplies) {
          const oldest = inWin[inWin.length - eff.rateMaxReplies];
          return frozen({ ok: false, reason: 'rate_limited', limit: eff.rateMaxReplies, windowMs: eff.rateWindowMs, retryAfterMs: Math.max(0, eff.rateWindowMs - (t - oldest)) });
        }
      }
      f.rounds += 1; day.friends[key] = f; day.global.rounds += 1;
      if (eff.rateLimitEnabled) kept.push(t);
      state.meta.rolling[key] = kept.slice(-1_000);
      saveState(state);
      const pub = frozen({ id: randomBytes(8).toString('hex'), peer: key, dayKey, createdAt: t, limits: eff });
      tickets.set(pub, { id: pub.id, peer: key, dayKey, limits: eff, createdAt: t, reservedTotal: 0, calls: 0 });
      return frozen({ ok: true, ticket: pub });
    } catch { return frozen({ ok: false, reason: 'ledger_error' }); }
    finally { releaseLock(token); }
  }
  /** 模型调用前预扣：验证 WeakMap ticket，按准入时锁定的策略 & dayKey 在单文件原子状态内预扣并登记租约（租约到期自动释放并发槽）。 */
  function reserveCall(ticket, estimatedInputTokens) {
    const ts = ticket && typeof ticket === 'object' ? tickets.get(ticket) : null;
    if (!ts) return frozen({ ok: false, reason: 'invalid_ticket' });
    if (!Number.isSafeInteger(estimatedInputTokens) || estimatedInputTokens < 0) return frozen({ ok: false, reason: 'invalid_estimate' });
    const token = acquireLock(); if (!token) return frozen({ ok: false, reason: 'lock_failed' });
    try {
      const t = now(); if (!clockGuardLocked(t)) return frozen({ ok: false, reason: 'clock_rolled_back' });
      const loaded = readState(); if (!loaded.ok) return frozen({ ok: false, reason: 'budget_state_corrupt' });
      const state = loaded.state; pruneLeases(state);
      if (state.meta.hardStop.locked) return frozen({ ok: false, reason: 'global_hard_stopped', hardStop: true });
      if (state.meta.leases.length >= MAX_CALLS) return frozen({ ok: false, reason: 'too_many_inflight' });
      // 当日当前生效上限实时重算：若主人在在途期间调低了上限，本次预扣也立即按新上限检查（不能吃旧快照放行）。
      const current = effectiveFor(ts.peer, ts.dayKey);
      const key = String(ts.peer); const day = dayOf(state, ts.dayKey); const f = day.friends[key] || { tokens: 0, calls: 0, rounds: 0, replies: 0 };
      const reserve = Math.max(1, estimatedInputTokens + ts.limits.maxTokens);
      if (current.friendTokenLimit !== null && f.tokens + reserve > current.friendTokenLimit) {
        return frozen({ ok: false, reason: 'friend_token_limit', limit: current.friendTokenLimit, used: f.tokens, reserve });
      }
      if (day.global.tokens + reserve > current.globalTokenLimit) {
        const wasLocked = state.meta.hardStop.locked;
        state.meta.hardStop = { locked: true, reason: 'global_budget_insufficient', since: t, dayKey: beijingDateKey(t) };
        try { saveState(state); } catch { return frozen({ ok: false, reason: 'ledger_error' }); }
        return frozen({ ok: false, reason: 'global_budget_insufficient', hardStop: true, events: wasLocked ? [] : [frozen({ type: 'hard_stop', reason: 'global_budget_insufficient', used: day.global.tokens, limit: current.globalTokenLimit })] });
      }
      f.tokens += reserve; f.calls += 1; day.friends[key] = f; day.global.tokens += reserve; day.global.calls += 1;
      const callId = randomBytes(8).toString('hex');
      state.meta.leases.push({ id: callId, dayKey: ts.dayKey, peer: key, expiresAt: t + LEASE_MS });
      saveState(state);
      ts.reservedTotal += reserve; ts.calls += 1;
      const pubCall = frozen({ id: callId, peer: key, dayKey: ts.dayKey, reserved: reserve, limits: ts.limits });
      calls.set(pubCall, { id: callId, ticket: ts, peer: key, dayKey: ts.dayKey, reserved: reserve, limits: ts.limits, settled: false });
      return frozen({ ok: true, call: pubCall, events: [] });
    } catch { return frozen({ ok: false, reason: 'ledger_error' }); }
    finally { releaseLock(token); }
  }
  /** 按真实 usage 结算：幂等；缺 usage 按预扣；单文件原子写账本+lease+锁存；超预扣丢弃结果并锁存；提醒按当前日生效上限。 */
  function settleCall(callHandle, usage) {
    const cs = callHandle && typeof callHandle === 'object' ? calls.get(callHandle) : null;
    if (!cs) return frozen({ ok: false, reason: 'invalid_call', discard: true });
    if (cs.settled) return frozen({ ok: false, reason: 'already_settled', discard: true });
    const token = acquireLock(); if (!token) return frozen({ ok: false, reason: 'lock_failed', discard: true, actual: cs.reserved });
    try {
      const t = now(); if (!clockGuardLocked(t)) return frozen({ ok: false, reason: 'clock_rolled_back', discard: true, actual: cs.reserved });
      const loaded = readState(); if (!loaded.ok) return frozen({ ok: false, reason: 'budget_state_corrupt', discard: true, actual: cs.reserved });
      const state = loaded.state; const day = dayOf(state, cs.dayKey);
      if (cs.settled) return frozen({ ok: false, reason: 'already_settled', discard: true });
      state.meta.leases = state.meta.leases.filter((l) => l.id !== cs.id);
      const usageMissing = usage === null || usage === undefined;
      const actualRaw = normalizeUsage(usage);
      const usageInvalid = !usageMissing && actualRaw === null; // 提供了 usage 却无法解析/越界/非安全整数：不是正常缺失
      const actual = actualRaw === null ? cs.reserved : actualRaw;
      const diff = actual - cs.reserved;
      const key = String(cs.peer); const f = day.friends[key] || { tokens: 0, calls: 0, rounds: 0, replies: 0 };
      f.tokens = Math.max(0, f.tokens + diff); day.friends[key] = f;
      day.global.tokens = Math.max(0, day.global.tokens + diff);
      const overrun = actual > cs.reserved;
      const currentLimit = globalLimitFor(cs.dayKey);
      const globalReached = day.global.tokens >= currentLimit;
      const friendReached = cs.limits.friendTokenLimit !== null && f.tokens >= cs.limits.friendTokenLimit;
      const wasLocked = state.meta.hardStop.locked; const events = [];
      let hardStopped = wasLocked;
      if (!wasLocked) {
        if (usageInvalid) { state.meta.hardStop = { locked: true, reason: 'invalid_usage', since: t, dayKey: beijingDateKey(t) }; hardStopped = true; events.push(frozen({ type: 'hard_stop', reason: 'invalid_usage', used: day.global.tokens, limit: currentLimit })); }
        else if (overrun) { state.meta.hardStop = { locked: true, reason: 'prepay_overrun', since: t, dayKey: beijingDateKey(t) }; hardStopped = true; events.push(frozen({ type: 'hard_stop', reason: 'prepay_overrun', used: day.global.tokens, limit: currentLimit })); }
        else if (globalReached) { state.meta.hardStop = { locked: true, reason: 'global_daily_token_limit', since: t, dayKey: beijingDateKey(t) }; hardStopped = true; events.push(frozen({ type: 'hard_stop', reason: 'global_daily_token_limit', used: day.global.tokens, limit: currentLimit })); }
      }
      if (day.alerts.limit !== currentLimit) day.alerts = { limit: currentLimit, w70: false, w90: false };
      const r = currentLimit > 0 ? day.global.tokens / currentLimit : 1;
      if (r >= 0.7 && !day.alerts.w70) { day.alerts.w70 = true; events.push(frozen({ type: 'alert', level: 70, used: day.global.tokens, limit: currentLimit })); }
      if (r >= 0.9 && !day.alerts.w90) { day.alerts.w90 = true; events.push(frozen({ type: 'alert', level: 90, used: day.global.tokens, limit: currentLimit })); }
      saveState(state);
      cs.settled = true;
      return frozen({ ok: true, actual, reserved: cs.reserved, overrun, usageInvalid, hardStopped, globalReached, friendReached, discard: overrun || usageInvalid, events });
    } catch { return frozen({ ok: false, reason: 'ledger_error', discard: true, actual: cs.reserved }); }
    finally { releaseLock(token); }
  }
  /** 取消尚未真正发起模型调用的预扣（如复核提示词配置错误）：原子退回预扣 tokens、调用次数与租约；仅给内部调用方在确认未发包时使用。 */
  function cancelCall(callHandle) {
    const cs = callHandle && typeof callHandle === 'object' ? calls.get(callHandle) : null;
    if (!cs) return frozen({ ok: false, reason: 'invalid_call' });
    if (cs.settled) return frozen({ ok: false, reason: 'already_settled' });
    const token = acquireLock(); if (!token) return frozen({ ok: false, reason: 'lock_failed' });
    try {
      if (!clockGuardLocked(now())) return frozen({ ok: false, reason: 'clock_rolled_back' });
      const loaded = readState(); if (!loaded.ok) return frozen({ ok: false, reason: 'budget_state_corrupt' });
      const state = loaded.state; const day = dayOf(state, cs.dayKey); const key = String(cs.peer);
      if (cs.settled) return frozen({ ok: false, reason: 'already_settled' });
      state.meta.leases = state.meta.leases.filter((l) => l.id !== cs.id);
      const f = day.friends[key] || { tokens: 0, calls: 0, rounds: 0, replies: 0 };
      f.tokens = Math.max(0, f.tokens - cs.reserved); f.calls = Math.max(0, f.calls - 1); day.friends[key] = f;
      day.global.tokens = Math.max(0, day.global.tokens - cs.reserved); day.global.calls = Math.max(0, day.global.calls - 1);
      saveState(state); cs.settled = true;
      return frozen({ ok: true, canceled: true, refunded: cs.reserved });
    } catch { return frozen({ ok: false, reason: 'ledger_error' }); }
    finally { releaseLock(token); }
  }
  function resumeHardStop() {
    const token = acquireLock(); if (!token) return frozen({ ok: false, reason: 'lock_failed' });
    try {
      if (!clockGuardLocked(now())) return frozen({ ok: false, reason: 'clock_rolled_back' });
      const loaded = readState(); if (!loaded.ok) return frozen({ ok: false, reason: 'budget_state_corrupt' });
      const state = loaded.state; if (!state.meta.hardStop.locked) return frozen({ ok: true, changed: false, alreadyRunning: true });
      const dayKey = todayKey(); const day = state.days[dayKey] || emptyDay(); const limit = globalLimitFor(dayKey);
      if (day.global.tokens >= limit) return frozen({ ok: false, reason: 'still_over_limit', used: day.global.tokens, limit });
      state.meta.hardStop = { locked: false, reason: '', since: 0, dayKey: '' };
      saveState(state);
      return frozen({ ok: true, changed: true, used: day.global.tokens, limit });
    } catch { return frozen({ ok: false, reason: 'ledger_error' }); }
    finally { releaseLock(token); }
  }
  function query(peer = null) {
    const emptyO = (dayKey) => ({ v: BUDGET_VERSION, date: dayKey, version: 0, global: {}, friends: {} });
    const bad = (dayKey, reason) => frozen({ dayKey, defaults: frozen(cloneDefaults()), overrides: emptyO(dayKey), effective: null, usage: { global: { tokens: 0, calls: 0, rounds: 0, replies: 0 }, friends: {} }, hardStop: { locked: true, reason, since: 0, dayKey }, corrupted: true, reason, rolling: peer !== null && peer !== undefined ? [] : undefined });
    const token = acquireLock(); if (!token) return bad(todayKey(), 'lock_failed');
    try {
      const dayKey = beijingDateKey(now());
      let defaults; let overrides;
      try { defaults = readDefaults(); overrides = readOverrides(dayKey); } catch { return bad(dayKey, 'budget_policy_corrupt'); }
      let effective = null;
      if (peer !== null && peer !== undefined) { try { effective = effectiveFor(peer, dayKey); } catch { return bad(dayKey, 'budget_policy_corrupt'); } }
      const loaded = readState();
      if (!loaded.ok) return frozen({ dayKey, defaults, overrides, effective, usage: { global: { tokens: 0, calls: 0, rounds: 0, replies: 0 }, friends: {} }, hardStop: { locked: true, reason: 'budget_state_corrupt', since: 0, dayKey }, corrupted: true, reason: 'budget_state_corrupt', rolling: peer !== null && peer !== undefined ? [] : undefined });
      const state = loaded.state; const day = state.days[dayKey] || emptyDay();
      return frozen({ dayKey, defaults, overrides, effective, usage: { global: day.global, friends: day.friends }, hardStop: state.meta.hardStop, leases: state.meta.leases.length, rolling: peer !== null && peer !== undefined ? (state.meta.rolling[String(peer)] || []) : undefined });
    } finally { releaseLock(token); }
  }
  function activeCalls() { const loaded = readState(); if (!loaded.ok) return 0; pruneLeases(loaded.state); return loaded.state.meta.leases.length; }
  return frozen({
    root: meta.root, lockFile, stateFile,
    todayKey, getDefaults: readDefaults, getValue, effectiveFor, getPeerUsage: peerUsage,
    setDefaults, setOverride, clearOverride, clearAllOverrides, beginRound, reserveCall, settleCall, cancelCall, resumeHardStop, query,
    activeCalls,
  });
}
