// 对外交流 · 回击/断联的可信执行层（模型无权调用）。
// 顺序固定：先把该 QQ 写入黑名单并持久化（同时移出生效名单、递增 epoch 使旧回合全部失效），
// 成功后才用「锁内返回的本次封禁 blockEpoch」签发一张绑定目标/封禁版本/批准文本/时效的一次性票据；
// 消费票据后在提交前即视为已用，最多调用一次 client.sendPrivate（有界等待，超时视为结果未知），不重试不补发。
// 回击失败/超时/未知都不回滚封禁；通知主人有界等待且每封禁事件至多一次；封禁提交后任何异常都必须保留 blocked:true 语义。
import { randomUUID } from 'node:crypto';
import { RETORT_FALLBACK_TEXT, validateRetortText, sha256Hex } from './constitution-gate.mjs';

function frozen(o) { return Object.freeze(o); }
function code(v) { return typeof v === 'string' && /^[a-z][a-z0-9_]{0,31}$/.test(v) ? v : 'unknown'; }
const TICKET_TTL_MS = 15000;
const DEFAULT_SEND_TIMEOUT_MS = 10000;
const DEFAULT_NOTIFY_TIMEOUT_MS = 5000;

/** 有界等待：超时只拒绝外层等待，不取消/不重试底层 Promise；底层后续 settle 都被消费，不产生未处理拒绝。 */
function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => { if (!done) { done = true; reject(new Error('timeout')); } }, ms);
    Promise.resolve(promise).then(
      (v) => { if (!done) { done = true; clearTimeout(timer); resolve(v); } },
      (e) => { if (!done) { done = true; clearTimeout(timer); reject(e); } },
    );
  });
}

/**
 * @param {object} deps
 * @param {object} deps.control 常驻控制面 store（须支持 isManageable/blockPeer/isBlocked/epoch/refresh；blockPeer 成功须返回 blockEpoch）
 * @param {{sendPrivate:(qq:number,text:string)=>Promise<any>}} deps.client OneBot 客户端
 * @param {()=>boolean} [deps.isClosed] 旧实例是否已进入 teardown
 * @param {(ev:{kind:'BLOCKED'|'BLOCK_FAILED',peer:number,source?:string,sent?:boolean,unknown?:boolean})=>any} [deps.notifyOwner] 固定最小通知
 * @param {(c:string,d?:string)=>any} [deps.log] 只写固定代号
 * @param {()=>number} [deps.now]
 * @param {string[]} [deps.registry] 对外敏感词注册表（回击二次校验用）
 * @param {number} [deps.sendTimeoutMs] 单次回击发送有界等待（默认 10s）
 * @param {number} [deps.notifyTimeoutMs] 单次主人通知有界等待（默认 5s）
 */
export function createRetortExecutor({ control, client, isClosed = () => false, notifyOwner = async () => false, log = () => {}, now = () => Date.now(), registry = [], sendTimeoutMs = DEFAULT_SEND_TIMEOUT_MS, notifyTimeoutMs = DEFAULT_NOTIFY_TIMEOUT_MS } = {}) {
  if (!control || typeof control.blockPeer !== 'function' || typeof control.isBlocked !== 'function' || typeof control.epoch !== 'function' || typeof control.refresh !== 'function' || typeof control.isManageable !== 'function') throw new Error('retort executor needs external control store');
  if (!client || typeof client.sendPrivate !== 'function') throw new Error('retort executor needs client.sendPrivate');
  if (!Number.isSafeInteger(sendTimeoutMs) || sendTimeoutMs <= 0 || sendTimeoutMs > 60000) throw new Error('retort executor sendTimeoutMs invalid');
  if (!Number.isSafeInteger(notifyTimeoutMs) || notifyTimeoutMs <= 0 || notifyTimeoutMs > 60000) throw new Error('retort executor notifyTimeoutMs invalid');
  const logSafe = (c, d) => { try { const r = log(c, d); if (r && typeof r.then === 'function') r.then(undefined, () => {}); } catch { /* noop */ } };
  let issued = 0;
  let consumed = 0;

  /**
   * @param {{peer:number, text?:string, textSource?:'model'|'fallback', originEpoch:number, attempt?:number, codes?:string[]}} input
   */
  async function execute(input = {}) {
    const peer = input && input.peer;
    if (!Number.isSafeInteger(peer) || !control.isManageable(peer)) return frozen({ status: 'invalid_peer', blocked: false });
    // originEpoch 是旧回合的有效授权版本，必须由可信管线显式传入安全整数；缺失/非法一律拒绝，不得退化成任意封禁。
    if (!Number.isSafeInteger(input.originEpoch)) {
      logSafe('external_retort_discarded', 'origin_missing');
      return frozen({ status: 'invalid_origin', blocked: false });
    }
    let committed = false;
    let notifyAttempted = false;
    let sent = false;
    let unknown = false;
    let ticketConsumed = false;
    let source = 'none';
    let finalText = null;
    const logStatus = (s, r) => { try { logSafe(s, r); } catch { /* noop */ } };

    async function tryNotifyBlocked(extra = {}) {
      if (notifyAttempted) return false;
      notifyAttempted = true;
      try {
        await withTimeout(Promise.resolve().then(() => notifyOwner({ kind: 'BLOCKED', peer, source, sent, unknown, ...extra })), notifyTimeoutMs);
        return true;
      } catch { logSafe('external_owner_notify_timeout', 'blocked'); return false; }
    }

    try {
      if (isClosed()) { logSafe('external_retort_discarded', 'closed'); return frozen({ status: 'closed', blocked: false }); }
      // 1) 确定性复核最终文本：模型候选不合规就换固定兜底句；若固定句也被 registry 等最终出站规则拦下，
      //    并不取消已独立确认的封禁——只是不发回击文字（finalText=null 时仍走先封禁流程）。
      if (input.textSource === 'model' && typeof input.text === 'string') {
        const checked = validateRetortText(input.text, { registry });
        if (checked.ok) { finalText = checked.text; source = 'model'; }
        else logSafe('external_retort_candidate_rejected', code(checked.error));
      }
      if (finalText === null) {
        const fb = validateRetortText(RETORT_FALLBACK_TEXT, { registry });
        if (fb.ok) { finalText = fb.text; source = 'fallback'; }
        else logSafe('external_retort_fallback_invalid');
      }
      // 2) 先封禁：锁内校验 originEpoch → 持久化黑名单 → 移出生效名单 → 递增好友版本；返回本次提交的 blockEpoch。
      let commit;
      try { commit = await control.blockPeer(peer, { expectedEpoch: input.originEpoch }); } catch { commit = null; }
      if (!commit || commit.ok !== true) {
        if (commit && commit.reason === 'stale_origin') {
          logSafe('external_block_skipped', 'stale_origin');
          return frozen({ status: 'stale_origin', blocked: false, reason: 'stale_origin' });
        }
        const reason = code(commit && commit.reason);
        logSafe('external_block_persist_failed', reason);
        try {
          await withTimeout(Promise.resolve().then(() => notifyOwner({ kind: 'BLOCK_FAILED', peer, reason })), notifyTimeoutMs);
        } catch { logSafe('external_owner_notify_timeout', 'block_failed'); }
        return frozen({ status: 'block_failed', blocked: false, reason });
      }
      if (commit.changed !== true) {
        logSafe('external_retort_discarded', 'already_blocked');
        return frozen({ status: 'already_blocked', blocked: true, changed: false });
      }
      committed = true;
      // 封禁已持久化：立刻同步通知管线可以清理旧上下文（绑定封禁时刻的旧线程代次）；之后即使进入回击发送/通知等待，
      // 主人即使解封并重新开始了新会话，旧 executor 返回后也不会再清线程（pipeline 不再在 execute 之后 clearThread）。
      if (typeof input.onBlocked === 'function') {
try { const r = input.onBlocked(peer); if (r && typeof r.then === 'function') r.then(undefined, () => logSafe('external_retort_on_blocked_error')); } catch { logSafe('external_retort_on_blocked_error'); }
      }
      if (finalText === null) {
        logSafe('external_retort_skipped', 'no_text');
        await tryNotifyBlocked();
        return frozen({ status: 'blocked_no_retort', blocked: true, changed: true, sent: false, unknown: false, textSent: false, source: 'none' });
      }
      // 3) 票据版本必须用锁内提交返回的 blockEpoch；不能 await 之后重新读当前 epoch（防被封禁/解封/再封禁交错绑到新周期）。
      const blockEpoch = Number.isSafeInteger(commit.blockEpoch) ? commit.blockEpoch : null;
      if (blockEpoch === null) {
        logSafe('external_retort_discarded', 'block_epoch_missing');
        unknown = true;
        await tryNotifyBlocked();
        return frozen({ status: 'blocked_no_retort', blocked: true, changed: true, sent: false, textSent: false, source });
      }
      issued += 1;
      const issuedAt = now();
      const ticket = frozen({
        id: randomUUID(), peer, blockEpoch, text: finalText, textHash: sha256Hex(finalText),
        issuedAt, exp: issuedAt + TICKET_TTL_MS, consumed: false,
      });
      // 4) 线性化最终票据校验与发送：真实控制面在共享文件锁内同步最新状态→核验(closed/过期/isEnabled/isBlocked/epoch/文本哈希)→
      //    立即同步调用 client.sendPrivate（不等待网络 Promise）→返回后释放锁；其他进程的解封/再封禁必须拿同一把锁，无法插入。
      //    老测试/无锁控制面回退到 refresh 后同步检查并直接调用（仅同进程无微任务间隙）。
      function finalTicketOk() {
        return (typeof control.isEnabled !== 'function' || control.isEnabled() === true)
          && !isClosed() && now() < ticket.exp
          && control.isBlocked(peer) && control.epoch(peer) === ticket.blockEpoch
          && sha256Hex(finalText) === ticket.textHash;
      }
      let sendPromise = null;
      let sendThrew = false;
      let discarded = false;
      if (typeof control.withFreshStateLocked === 'function') {
        const res = control.withFreshStateLocked(() => {
          if (!finalTicketOk()) return { ok: false, error: 'ticket_invalid' };
          ticketConsumed = true; consumed += 1;
          try { return { ok: true, promise: client.sendPrivate(peer, ticket.text) }; }
          catch { return { ok: true, sendThrew: true }; }
        });
        if (!res || res.ok !== true) discarded = true;
        else if (res.sendThrew === true) { sendThrew = true; logSafe('external_retort_send_failed', source); }
        else sendPromise = res.promise;
      } else {
        let refreshed = true; try { control.refresh(); } catch { refreshed = false; }
        if (!refreshed || !finalTicketOk()) discarded = true;
        else {
          ticketConsumed = true; consumed += 1;
          try { sendPromise = client.sendPrivate(peer, ticket.text); }
          catch { sendThrew = true; logSafe('external_retort_send_failed', source); }
        }
      }
      if (discarded) {
        logSafe('external_retort_discarded', 'ticket_invalid');
        await tryNotifyBlocked();
        return frozen({ status: 'discarded', blocked: true, changed: true, sent: false, unknown: false, textSent: false, source, ticketConsumed: false });
      }
      if (!sendThrew) {
        try { await withTimeout(Promise.resolve(sendPromise), sendTimeoutMs); sent = true; }
        catch (e) {
          if (e && e.message === 'timeout') { unknown = true; logSafe('external_retort_send_unknown', source); }
          else logSafe('external_retort_send_failed', source);
        }
      }
      if (sent) logSafe('external_retort_sent', source);
      const status = sent ? 'RETORT_SENT_BLOCKED' : (unknown ? 'RETORT_UNKNOWN_BLOCKED' : 'RETORT_FAILED_BLOCKED');
      // 5) 每形成一个持久封禁事件只通知主人一次（有界等待，失败/超时不影响封禁不回滚）；sent/unknown 让固定模板如实描述回击结果。
      await tryNotifyBlocked();
      return frozen({ status, blocked: true, changed: true, sent, unknown, textSent: sent, source, ticketConsumed: true });
    } catch {
      logSafe('external_retort_exception');
      if (committed) {
        // 封禁已经持久化：提交后任何异常都必须保留 blocked:true，并仍尝试通知一次；不能把已生效封禁报告成 blocked:false。
        await tryNotifyBlocked({ unknown: true });
        return frozen({ status: 'post_commit_error', blocked: true, changed: true, sent, unknown: true, textSent: sent, source, ticketConsumed });
      }
      return frozen({ status: 'error', blocked: false });
    }
  }

  return frozen({ execute, stats: () => frozen({ ticketsIssued: issued, ticketsConsumed: consumed }) });
}
