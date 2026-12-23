// 对外聊天推理强度设置：默认 low（DSH DeepSeek 适配器支持 off/low/high/max）。
// 持久化在对外工作区 runtime/external-settings.json；每次 get() 读盘，QQ 主号指令 / CLI / 手工改文件都能即时生效，无需重载。
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { loadExternalPolicy, DEFAULT_EXTERNAL_WORKSPACE } from './external-workspace.mjs';

export const REASONING_EFFORTS = Object.freeze(['off', 'low', 'high', 'max']);
export const DEFAULT_REASONING_EFFORT = 'low';
const LOCK_WAIT_MS = 2_000;
const EFFORT_ALIASES = new Map([
  ['low', 'low'], ['l', 'low'], ['lowest', 'low'], ['低', 'low'], ['低档', 'low'], ['最低', 'low'], ['最低档', 'low'],
  ['high', 'high'], ['h', 'high'], ['高', 'high'], ['高档', 'high'],
  ['max', 'max'], ['maximum', 'max'], ['最高', 'max'], ['最高档', 'max'], ['最大', 'max'], ['max档', 'max'],
  ['off', 'off'], ['关', 'off'], ['关闭', 'off'], ['关闭思考', 'off'], ['不思考', 'off'],
]);

export function normalizeReasoningEffort(v) {
  if (typeof v !== 'string') return null;
  const key = v.trim().toLowerCase();
  return EFFORT_ALIASES.get(key) ?? null;
}
function sleepSync(ms) { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* noop */ } }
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

/**
 * @param {{root?:string, defaultEffort?:string, now?:()=>number}} opts
 */
export function createReasoningSettings({ root = DEFAULT_EXTERNAL_WORKSPACE, defaultEffort, now = () => Date.now() } = {}) {
  const meta = loadExternalPolicy(root);
  const settingsFile = path.join(meta.root, 'runtime', 'external-settings.json');
  const lockFile = path.join(meta.root, 'runtime', 'external-settings.lock');
  const fallback = normalizeReasoningEffort(defaultEffort) || DEFAULT_REASONING_EFFORT;
  let lastInvalidSig = '';

function get() {
try {
// 拒绝符号链接/非普通文件：设置文件只能就是工作区 runtime 下的普通 JSON，不能被链接到工作区外。
const lst = fs.lstatSync(settingsFile);
if (lst.isSymbolicLink() || !lst.isFile()) return fallback;
const raw = fs.readFileSync(settingsFile, 'utf8');
      let obj = null; try { obj = JSON.parse(raw); } catch { obj = null; }
      if (obj && obj.v === 1 && REASONING_EFFORTS.includes(obj.reasoningEffort)) { lastInvalidSig = ''; return obj.reasoningEffort; }
      // 文件损坏/非法：不采用未知值，回退到默认档（defaultEffort 合法值或 low）
      const st = fs.statSync(settingsFile); const sig = `${st.mtimeMs}:${st.size}`;
      if (sig !== lastInvalidSig) { lastInvalidSig = sig; }
      return fallback;
    } catch (e) {
      if (e && e.code === 'ENOENT') return fallback;
      return fallback;
    }
  }
  function acquireLock() {
    fs.mkdirSync(path.dirname(lockFile), { recursive: true });
    const token = randomBytes(12).toString('hex'); const start = Date.now();
    for (;;) {
      if (Date.now() - start >= LOCK_WAIT_MS) return null;
      try {
        const fd = fs.openSync(lockFile, 'wx', 0o600);
        try { fs.writeSync(fd, JSON.stringify({ v: 1, token, pid: process.pid, ts: Date.now() })); } finally { fs.closeSync(fd); }
        return token;
      } catch (e) {
        if (!e || e.code !== 'EEXIST') return null;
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
  /** 写入新档位；同一把 wx+token 锁，绝不自动回收锁（崩溃残留可由 dsh-externalctl unlock 一并清理）。 */
  function set(level) {
    const value = normalizeReasoningEffort(level);
    if (!value) return Object.freeze({ ok: false, reason: 'invalid_effort', value: get() });
    const token = acquireLock();
    if (!token) return Object.freeze({ ok: false, reason: 'lock_failed', value: get() });
    try {
      const cur = get();
      let exists = true; try { fs.accessSync(settingsFile); } catch { exists = false; }
      if (exists && cur === value) return Object.freeze({ ok: true, changed: false, value });
      atomicWrite(settingsFile, JSON.stringify({ v: 1, reasoningEffort: value, updatedAt: new Date(now()).toISOString() }) + '\n');
      return Object.freeze({ ok: true, changed: true, value });
    } catch {
      return Object.freeze({ ok: false, reason: 'persist_failed', value: get() });
    } finally { releaseLock(token); }
  }
return Object.freeze({ get, set, defaultEffort: fallback });
}
