// 对外聊天连发合并器：每个线程独立缓冲；静默窗口 + 首条起硬截止 + 最大条数/总字数；同线程批次串行处理，不无限延后，不丢消息。
const DEFAULT_SILENCE_MS = 1_500;
const DEFAULT_MAX_WAIT_MS = 4_000;
const DEFAULT_MAX_MESSAGES = 5;
const DEFAULT_MAX_CHARS = 3_000;
const cpLen = (s) => Array.from(s).length;

/**
 * @param {{getPolicy:(key:string)=>any, runBatch:(key:string, batch:any)=>Promise<any>, now?:()=>number, setTimer?:Function, clearTimer?:Function}} deps
 */
export function createBurstMerger({ getPolicy, runBatch, now = () => Date.now(), setTimer = setTimeout, clearTimer = clearTimeout, onError = null } = {}) {
  if (typeof getPolicy !== 'function' || typeof runBatch !== 'function') throw new Error('burst merger needs getPolicy/runBatch');
  const states = new Map();
  let closed = false;
  const MAX_STATES = 2000;
  const MAX_PENDING_PER_THREAD = 16;

  function policyFor(key) {
    let p = null; try { p = getPolicy(key); } catch { p = null; }
    const num = (v, d, min, max) => (Number.isSafeInteger(v) && v >= min && v <= max ? v : d);
    return {
      silenceMs: num(p && p.mergeSilenceMs, DEFAULT_SILENCE_MS, 100, 10_000),
      maxWaitMs: num(p && p.mergeMaxWaitMs, DEFAULT_MAX_WAIT_MS, 500, 20_000),
      maxMessages: num(p && p.mergeMaxMessages, DEFAULT_MAX_MESSAGES, 1, 20),
      maxChars: num(p && p.mergeMaxChars, DEFAULT_MAX_CHARS, 200, 6_000),
    };
  }
  function clearBufTimers(buf) {
    if (!buf) return;
    if (buf.silenceTimer !== null) { try { clearTimer(buf.silenceTimer); } catch { /* noop */ } buf.silenceTimer = null; }
    if (buf.deadlineTimer !== null) { try { clearTimer(buf.deadlineTimer); } catch { /* noop */ } buf.deadlineTimer = null; }
  }
  function resolveBuf(buf, result) {
    for (const w of buf.waiters) { try { w(result); } catch { /* noop */ } }
    buf.waiters.length = 0;
  }
  function flush(key, reason = 'silence') {
    const st = states.get(key); if (!st || !st.buf) return;
    const buf = st.buf; st.buf = null; clearBufTimers(buf);
    buf.flushReason = reason;
    st.pending += 1;
    st.processing = st.processing.then(async () => {
      if (closed) { resolveBuf(buf, Object.freeze({ status: 'STOPPED', reason: 'external_closed' })); st.pending -= 1; if (!st.buf && st.pending === 0 && states.get(key) === st) states.delete(key); return; }
      let result;
      let timer = null;
      try {
        // 单批运行有界超时（默认 120s，可由 policy.batchTimeoutMs 覆盖为 1s..300s），避免上游永不完成时队列无限阻塞。
        const rawTimeout = buf.policy.batchTimeoutMs;
        const batchTimeoutMs = Number.isSafeInteger(rawTimeout) && rawTimeout >= 1000 && rawTimeout <= 300000 ? rawTimeout : 120000;
        result = await Promise.race([Promise.resolve(runBatch(key, buf)), new Promise((resolve) => { timer = setTimer(() => resolve(Object.freeze({ status: 'STOPPED', reason: 'timeout' })), batchTimeoutMs); })]);
      } catch (e) { try { if (process.env.DSH_BUDGET_DEBUG) console.error('[dsh-qq-bridge] burst batch failed: internal_error'); } catch { /* noop */ } try { if (typeof onError === 'function') onError(new Error('internal_error')); } catch { /* noop */ } result = Object.freeze({ status: 'STOPPED', reason: 'internal_error' }); }
      finally { if (timer !== null) { try { clearTimer(timer); } catch { /* noop */ } } }
      resolveBuf(buf, result);
      st.pending -= 1;
      if (!st.buf && st.pending === 0 && states.get(key) === st) states.delete(key);
    });
  }
  function scheduleSilence(key, buf) {
    if (buf.silenceTimer !== null) { try { clearTimer(buf.silenceTimer); } catch { /* noop */ } }
    buf.silenceTimer = setTimer(() => {
      buf.silenceTimer = null;
      const st = states.get(key);
      if (!st || st.buf !== buf) return; // 旧 timer 不能 flush 后续新批次
      flush(key, 'silence');
    }, buf.policy.silenceMs);
  }
  function startBuffer(key, item, policy) {
    const st = states.get(key);
    const t = now();
    const buf = {
      items: [item], waiters: [item.resolve], epoch: item.epoch, origin: item.origin,
      firstAt: t, lastAt: t, chars: cpLen(item.text), policy, silenceTimer: null, deadlineTimer: null, flushReason: '',
    };
    st.buf = buf;
    scheduleSilence(key, buf);
    buf.deadlineTimer = setTimer(() => {
      buf.deadlineTimer = null;
      const cur = states.get(key);
      if (!cur || cur.buf !== buf) return;
      flush(key, 'deadline');
    }, policy.maxWaitMs);
    return buf;
  }
  function enqueue({ key, text, epoch = 0, origin = '', meta = null }) {
    if (closed) return Promise.resolve(Object.freeze({ status: 'STOPPED', reason: 'external_closed' }));
    if (typeof key !== 'string' || typeof text !== 'string' || !text) return Promise.resolve(Object.freeze({ status: 'STOPPED', reason: 'nontext_or_empty' }));
    const policy = policyFor(key);
    if (cpLen(text) > policy.maxChars) return Promise.resolve(Object.freeze({ status: 'STOPPED', reason: 'merge_message_too_long' }));
    let st = states.get(key);
    if (!st) {
      if (states.size >= MAX_STATES) return Promise.resolve(Object.freeze({ status: 'STOPPED', reason: 'too_many_threads' }));
      st = { buf: null, processing: Promise.resolve(), pending: 0 }; states.set(key, st);
    }
    if (st.pending >= MAX_PENDING_PER_THREAD) return Promise.resolve(Object.freeze({ status: 'STOPPED', reason: 'queue_full' }));
    return new Promise((resolve) => {
      const item = { text, epoch, origin, meta, resolve };
      let buf = st.buf;
      if (buf) {
        const p = buf.policy;
        const mismatch = buf.epoch !== epoch || buf.origin !== origin;
        const overflow = buf.items.length >= p.maxMessages || buf.chars + cpLen(text) > p.maxChars;
        if (mismatch || overflow) { flush(key, mismatch ? 'auth_changed' : 'limit'); buf = null; }
      }
      if (!buf) {
        startBuffer(key, item, policy);
        return;
      }
      buf.items.push(item); buf.waiters.push(resolve); buf.chars += cpLen(text); buf.lastAt = now();
      scheduleSilence(key, buf);
      if (buf.items.length >= buf.policy.maxMessages) flush(key, 'max_messages');
    });
  }
  function close() {
    if (closed) return; closed = true;
    for (const [key, st] of states) {
      if (st.buf) { clearBufTimers(st.buf); resolveBuf(st.buf, Object.freeze({ status: 'STOPPED', reason: 'external_closed' })); st.buf = null; }
    }
  }
  return Object.freeze({ enqueue, close, pendingCount: () => [...states.values()].filter((s) => s.buf).length });
}
