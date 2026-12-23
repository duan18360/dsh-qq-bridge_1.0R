// 对外交流 · ExternalRpcHandler 纯逻辑管线（模型调用/传输由桥注入；不含任何主人记忆/工具）
// 一个外部 thread 只维护自己的简短对话历史；模型原始输出永不直接发送：
// raw model text → gate.authorize(严格 JSON) → 闸门批准 → consume → ApprovedEgress。
// 不支持流式：runModel 必须是「一次性返回完整字符串」的函数；桥的 runModel 不得接旧 AgentRpcHandler 的流式发送。
// 异常安全：所有外部调用（store/runModel/gate/egress/notify/log）都有边界；发送阶段异常只返回固定 STOPPED，不自动重试/重发。

import { canonicalTargetId, ROUTE } from './route-classifier.mjs';
import { deliverApproved } from './approved-egress.mjs';
import { RETORT_FALLBACK_TEXT } from './constitution-gate.mjs';
import { createHash } from 'node:crypto';

const MAX_HISTORY_MESSAGES = 16;
const MAX_HISTORY_CHARS = 6000;
const MAX_RAW_OUTPUT_CHARS = 20000;
const MAX_USER_INPUT_CHARS = 4000;
const DELIVERY_STATUSES = new Set(['SENT_TEXT', 'SENT_WITH_STICKERS', 'NOT_APPROVED', 'BAD_TARGET', 'BAD_TRANSPORT', 'BAD_TEXT', 'BAD_STICKERS', 'TEXT_FAILED', 'STICKER_FAILED']);
const AUTH_STATUSES = new Set(['PENDING_CONSUME', 'RETORT', 'STOP', 'BLOCKED', 'REJECTED']);
const STOP_ACTIONS = new Set(['REWRITE', 'SILENCE', 'REFUSE_AND_NOTIFY_OWNER']);
const CODE_RE = /^[A-Z][A-Z0-9_]{0,32}$/;
// parseAudit 只会返回下列纯格式/契约类原因码；其它 REJECTED（路由/附件/时钟/闸门内部/模板被拦等）一律不重试。
const FORMAT_RETRY_REASONS = new Set([
  'audit_allow_empty_text', 'audit_allow_must_have_no_codes', 'audit_bad_action', 'audit_bad_code', 'audit_bad_sticker_id',
  'audit_codes_duplicate', 'audit_codes_not_array', 'audit_codes_too_many', 'audit_duplicate_key', 'audit_duplicate_sticker',
  'audit_empty', 'audit_fields_mismatch', 'audit_final_text_not_string', 'audit_final_text_not_well_formed', 'audit_final_text_too_long',
  'audit_json_parse_error', 'audit_non_allow_must_have_empty_stickers', 'audit_non_allow_must_have_empty_text', 'audit_not_bare_json',
  'audit_not_object', 'audit_not_string', 'audit_rewrite_only_for_soft_codes', 'audit_sticker_bad_fields', 'audit_sticker_bad_type',
  'audit_stickers_not_array', 'audit_structure_unreadable', 'audit_too_large', 'audit_too_many_stickers',
  'audit_insult_code_only_for_retort', 'audit_retort_missing_insult', 'audit_retort_tone_not_allowed', 'audit_retort_mixed_must_have_empty_text',
]);
// 只把 runner 自己抛出的固定错误消息精确映射成日志代号；其余一切（哪怕形似 external ...）记 unknown，绝不透传任意 Error.message。
const MODEL_ERROR_CODES = new Map([
  ['external history invalid', 'external_history_invalid'],
  ['external model config error', 'external_model_config_error'],
  ['external model timeout', 'external_model_timeout'],
  ['external model failed', 'external_model_failed'],
  ['external model output too long', 'external_model_output_too_long'],
  ['external model unfinished', 'external_model_unfinished'],
  ['external model protocol error', 'external_model_protocol_error'],
  ['external model empty output', 'external_model_empty_output'],
]);

function frozen(o) { return Object.freeze(o); }
function threadAlias(threadKey) { return createHash('sha256').update(String(threadKey), 'utf8').digest('hex').slice(0, 16); }
function safeReason(v) { return typeof v === 'string' && /^[a-z][a-z0-9_]{0,64}$/.test(v) ? v : 'unknown'; }
/** 只把 runner 自己抛出的固定英文短句归一成日志代号；任何其他异常（可能带 provider 原文）一律记为 unknown。 */
function modelErrorCode(e) {
  return e instanceof Error && MODEL_ERROR_CODES.has(e.message) ? MODEL_ERROR_CODES.get(e.message) : 'unknown';
}
function stopped(reason, extra = {}) { return frozen({ status: 'STOPPED', reason, ...extra }); }

/**
 * @param {object} deps
 * @param {object} deps.gate createGate 实例（外部模式：registry + stickers + secret）
 * @param {(ctx:{threadKey:string,messages:Array<{role:string,text:string}>,attempt:number,rewriteHint:string[]})=>Promise<string>|string} deps.runModel
 * @param {object|null} [deps.dialogueStore] createDialogueStore 实例；提供后持久化外部线程历史
 * @param {(event:{kind:string,threadRef:string,attempt:number,codes:string[]})=>any} [deps.notifyOwner] 只收最小事件
 * @param {(c:string,t:string)=>any} [deps.log] 只写固定代号，不写原文/敏感值
 * @param {((ctx:{history:Array,userText:string,candidate:string,codes:string[],attempt:number})=>Promise<{insultConfirmed:boolean,retortSafe:boolean}>)|null} [deps.reviewRetort] 独立语义复核（无工具模型）；只有明确确认才允许断联
 * @param {{execute:(ctx:object)=>Promise<object>}|null} [deps.retortExecutor] 受控执行层：先持久化拉黑，再一次性票据至多发送一次回击/兜底句
 */
export function createExternalPipeline({ gate, runModel, notifyOwner = () => {}, log = () => {}, dialogueStore = null, reviewRetort = null, retortExecutor = null } = {}) {
  if (!gate || typeof gate.authorize !== 'function' || typeof gate.consume !== 'function') throw new Error('external pipeline needs gate');
  if (typeof runModel !== 'function') throw new Error('external pipeline needs runModel');
  if (typeof notifyOwner !== 'function') throw new Error('notifyOwner must be function');
  if (dialogueStore !== null && (typeof dialogueStore !== 'object' || typeof dialogueStore.append !== 'function' || typeof dialogueStore.getHistory !== 'function')) throw new Error('dialogueStore must be null or a dialogue store');
  if (reviewRetort !== null && typeof reviewRetort !== 'function') throw new Error('reviewRetort must be null or a function');
  if (retortExecutor !== null && (typeof retortExecutor !== 'object' || typeof retortExecutor.execute !== 'function')) throw new Error('retortExecutor must be null or an executor');
  const threads = new Map(); // 无 dialogueStore 时的内存历史
  const MAX_MEMORY_THREADS = 2000;
  const threadQueues = new Map(); // 同一外部线程串行执行，防普通回合与回击回合并发
  const RETORT_STATUSES = new Set(['invalid_peer', 'invalid_origin', 'closed', 'stale_origin', 'block_failed', 'already_blocked', 'blocked_no_retort', 'discarded', 'post_commit_error', 'error', 'RETORT_SENT_BLOCKED', 'RETORT_UNKNOWN_BLOCKED', 'RETORT_FAILED_BLOCKED']);
  const logSafe = (code, detail) => {
    try {
      const r = log(code, detail);
      if (r && typeof r.then === 'function') r.then(undefined, () => {});
    } catch { /* 日志失败不影响主流程 */ }
  };

  function pushHistory(threadKey, role, text) {
    if (typeof text !== 'string' || !text.trim()) return;
    const list = threads.get(threadKey) ?? [];
    list.push(Object.freeze({ role, text: text.slice(0, 2000) }));
    let total = list.reduce((n, m) => n + m.text.length, 0);
    while (list.length > MAX_HISTORY_MESSAGES || total > MAX_HISTORY_CHARS) {
      const removed = list.shift(); if (!removed) break; total -= removed.text.length;
    }
    if (!threads.has(threadKey) && threads.size >= MAX_MEMORY_THREADS) {
      const oldest = threads.keys().next().value;
      if (oldest !== undefined) threads.delete(oldest);
    }
    threads.delete(threadKey);
    threads.set(threadKey, list);
  }

  /** 清掉某外部线程的短期记忆；有持久化 store 时同步删除文件中的该线程，失败返回 false。 */
  function clearThread(threadKey) {
    if (dialogueStore) {
      if (typeof dialogueStore.removeThread !== 'function') return false;
      try { const r = dialogueStore.removeThread(threadKey); return !!(r && r.ok === true); } catch { return false; }
    }
    threads.delete(threadKey); return true;
  }

  async function handleCore({ classification, userText, transport, originEpoch = null, historyLimits = null, isOriginCurrent = null } = {}) {
    if (!classification || typeof classification !== 'object') return stopped('classification_missing');
    // 大号私聊绝不允许进入对外管线；未知路由一律停。
    if (classification.route !== ROUTE.EXTERNAL_PRIVATE && classification.route !== ROUTE.EXTERNAL_GROUP) return stopped('not_external_route');
    if (classification.risk !== 'external_normal' && classification.risk !== 'external_high') return stopped('bad_risk_label');
    // route/scope/risk 必须是有限合法组合：群聊不能套用私聊的 external_normal 低风险策略。
    const comboOk = (classification.route === ROUTE.EXTERNAL_PRIVATE && classification.scope === 'private' && classification.risk === 'external_normal')
      || (classification.route === ROUTE.EXTERNAL_GROUP && classification.scope === 'group' && classification.risk === 'external_high');
    if (!comboOk) return stopped('route_combo_invalid');
    if (!Number.isSafeInteger(classification.botLoginQq) || classification.botLoginQq <= 0) return stopped('bot_login_invalid');
    if (typeof userText !== 'string' || !userText.trim()) return stopped('empty_user_text');
    if (userText.length > MAX_USER_INPUT_CHARS) return stopped('user_text_too_long');
    if (!transport || typeof transport !== 'object') return stopped('transport_missing');
    const expectedTarget = canonicalTargetId({ botLoginQq: classification.botLoginQq, scope: classification.scope, targetId: classification.targetId, peerId: classification.peerId });
    if (!expectedTarget || transport.targetId !== expectedTarget) return stopped('egress_target_mismatch');

    const threadKey = expectedTarget;
    const gateRoute = classification.route === ROUTE.EXTERNAL_GROUP ? { kind: 'external_high' } : { kind: 'external_normal' };
    let history;
    if (dialogueStore) {
      let ap;
      try { ap = dialogueStore.append(threadKey, 'user', userText); } catch { return stopped('dialogue_memory_error'); }
      if (!ap || ap.ok !== true) return stopped('dialogue_memory_error');
      try {
        const hOpts = historyLimits && Number.isSafeInteger(historyLimits.limit) && historyLimits.limit > 0 && Number.isSafeInteger(historyLimits.maxChars) && historyLimits.maxChars > 0
          ? { limit: historyLimits.limit, maxChars: historyLimits.maxChars } : null;
        history = hOpts ? dialogueStore.getHistory(threadKey, hOpts) : dialogueStore.getHistory(threadKey);
      } catch { return stopped('dialogue_memory_error'); }
      if (!Array.isArray(history)) return stopped('dialogue_memory_error');
    } else {
      pushHistory(threadKey, 'user', userText);
      history = (threads.get(threadKey) ?? []).map((m) => ({ ...m }));
    }
    // 独立语义筛查（任务 A）：对每一条符合资格的外部纯文字私聊都先跑，不依赖主模型先判 RETORT/ALLOW。
    // 主模型误判成 ALLOW/REFUSE/SILENCE、格式重试或调用失败都不能让明确侮辱漏过独立复核；筛查器异常/超时按未确认。
    let preScreen = null;
    const reviewEnabled = classification.route === ROUTE.EXTERNAL_PRIVATE && typeof reviewRetort === 'function';
    if (reviewEnabled) {
      try { preScreen = await reviewRetort({ threadKey, history, userText, candidate: '', codes: ['INSULT'], attempt: 0, phase: 'screen' }); } catch { preScreen = null; }
    }
    if (reviewEnabled && preScreen && preScreen.insultConfirmed === true) {
      if (!retortExecutor || !Number.isSafeInteger(originEpoch)) {
        logSafe('external_retort_context_missing', retortExecutor ? 'origin_epoch' : 'executor');
        return stopped('retort_context_missing', { attempt: 0 });
      }
      // 独立复核已确认侮辱：主模型只用来尝试生成一句回击候选，无论它输出什么（ALLOW/REFUSE/乱码/报错）都绝不按普通回复发送。
      let candidate = ''; let candidateValid = false;
      try {
        const raw = await runModel({ threadKey, messages: history, attempt: 0, rewriteHint: [] });
        if (typeof raw === 'string' && raw.length <= MAX_RAW_OUTPUT_CHARS) {
          let auth = null;
          try { auth = gate.authorize({ route: gateRoute, auditRaw: raw, targetId: expectedTarget, attachments: [] }); } catch { auth = null; }
          if (auth && auth.status === 'RETORT' && auth.useFallback === false && typeof auth.candidate === 'string' && auth.candidate.trim()) {
            candidate = auth.candidate; candidateValid = true;
          }
        }
      } catch { /* 主模型失败/超时仍走固定兜底句并封禁 */ }
      let chosen = RETORT_FALLBACK_TEXT; let textSource = 'fallback';
      if (candidateValid) {
        let safeReview = null;
        try { safeReview = await reviewRetort({ threadKey, history, userText, candidate, codes: ['INSULT'], attempt: 1, phase: 'retort' }); } catch { safeReview = null; }
        if (safeReview && safeReview.insultConfirmed === true && safeReview.retortSafe === true) { chosen = candidate; textSource = 'model'; }
        else logSafe('external_retort_use_fallback', 'unsafe_candidate');
      } else logSafe('external_retort_use_fallback', 'no_candidate');
      let out = null;
      try {
        // onBlocked 在受控执行层持久化封禁成功的同一时刻同步回调，清掉旧回合上下文；
        // 之后即使发送/通知等待期间主人解封并建立新上下文，旧 executor 返回也不会再清线程。
        out = await retortExecutor.execute({
          peer: classification.peerId, text: chosen, textSource, attempt: 0, codes: ['INSULT'], originEpoch,
          onBlocked: () => { if (!clearThread(threadKey)) logSafe('external_thread_clear_failed', 'after_block'); },
        });
      } catch { out = null; }
      if (!out || typeof out !== 'object' || typeof out.status !== 'string' || !RETORT_STATUSES.has(out.status)) {
        logSafe('external_retort_result', 'executor_exception');
        return stopped('retort_executor_error', { attempt: 0 });
      }
      const blocked = out.blocked === true;
      logSafe('external_retort_result', safeReason(out.status.toLowerCase()));
      return frozen({
        status: out.status, action: 'RETORT_AND_BLOCK', attempt: 0, blocked, screenConfirmed: true,
        changed: out.changed === true, textSent: out.textSent === true,
      });
    }
    let attempt = 0;
    let rewriteHint = [];

    for (; attempt <= 2; attempt++) {
      let raw;
      try { raw = await runModel({ threadKey, messages: history, attempt, rewriteHint }); }
      catch (e) { logSafe('external_model_error', modelErrorCode(e) + '_attempt_' + attempt); return stopped('model_error', { attempt }); }
      if (typeof raw !== 'string' || raw.length > MAX_RAW_OUTPUT_CHARS) return stopped('model_output_invalid', { attempt });
      let auth;
      try { auth = gate.authorize({ route: gateRoute, auditRaw: raw, targetId: expectedTarget, attachments: [] }); }
      catch { return stopped('gate_error', { attempt }); }
      if (!auth || typeof auth !== 'object' || Array.isArray(auth) || typeof auth.status !== 'string' || !AUTH_STATUSES.has(auth.status)) return stopped('gate_error', { attempt });

      if (auth.status === 'PENDING_CONSUME') {
        // 拉黑/解封/彻底停止/来源代次变化后，旧回合即使模型刚返回也不得再消费或发送。
        const contextCurrent = () => {
          if (classification.route !== ROUTE.EXTERNAL_PRIVATE || !Number.isSafeInteger(originEpoch) || typeof isOriginCurrent !== 'function') return true;
          try { return isOriginCurrent({ classification, originEpoch, threadKey }) === true; } catch { return false; }
        };
        if (!contextCurrent()) return stopped('stale_context', { attempt });
        if ((auth.action !== 'ALLOW' && auth.action !== 'REFUSE')
          || typeof auth.token !== 'string' || typeof auth.text !== 'string'
          || !Array.isArray(auth.attachments) || !Array.isArray(auth.stickers)) return stopped('gate_error', { attempt });
        let consumed;
        try { consumed = gate.consume(auth.token, { text: auth.text, targetId: expectedTarget, attachments: auth.attachments, stickers: auth.stickers, threadId: threadKey }); }
        catch { return stopped('gate_consume_error', { attempt }); }
        if (!consumed || typeof consumed !== 'object' || consumed.ok !== true) return stopped('gate_consume_rejected', { detail: safeReason(consumed?.reason), attempt });
        if (!contextCurrent()) return stopped('stale_context', { attempt });
        let delivered;
        try { delivered = await deliverApproved(consumed, transport); } catch { return stopped('egress_exception', { attempt }); }
        if (!delivered || typeof delivered !== 'object' || typeof delivered.textSent !== 'boolean' || !Array.isArray(delivered.stickersSent) || !DELIVERY_STATUSES.has(delivered.status)) {
          return stopped('egress_invalid_result', { attempt });
        }
        if (delivered.textSent) {
          // 旧回合可能已提交平台发送但 Promise 很晚才成功返回；只有它发起时的私聊上下文（active+epoch）仍然有效才写 assistant 历史，
          // 防封禁/解封/重新开始后旧文本被追加进新上下文（新线程由 fresh 机制在首个新入站前清理）。
          let contextCurrent = true;
          if (classification.route === ROUTE.EXTERNAL_PRIVATE && Number.isSafeInteger(originEpoch) && typeof isOriginCurrent === 'function') {
            try { contextCurrent = isOriginCurrent({ classification, originEpoch, threadKey }) === true; } catch { contextCurrent = false; }
          }
          if (!contextCurrent) logSafe('assistant_memory_discarded', 'stale_context');
          else if (dialogueStore) {
            try {
              const ap = dialogueStore.append(threadKey, 'assistant', auth.text);
              if (!ap || ap.ok !== true) logSafe('assistant_memory_failed', safeReason(ap?.reason));
            } catch { logSafe('assistant_memory_failed', 'exception'); }
          } else pushHistory(threadKey, 'assistant', auth.text);
        }
        logSafe('external_egress', delivered.status);
        return frozen({ status: delivered.status, action: auth.action, attempt, textSent: delivered.textSent, stickersSent: delivered.stickersSent });
      }

      if (auth.status === 'RETORT') {
        // 新动作只允许外部私聊：群聊没有「按 QQ 号单独断联」的语义，出现即停，不封禁不发送。
        if (classification.route !== ROUTE.EXTERNAL_PRIVATE) return stopped('retort_private_only', { attempt });
        if (!reviewRetort || !retortExecutor) return stopped('retort_unavailable', { attempt });
        // 能走到正常循环说明独立语义筛查未确认侮辱（或筛查器异常/未配置）；主模型单方面 RETORT 不能封禁、不能回击。
        logSafe('external_insult_unconfirmed', 'attempt_' + attempt);
        return stopped('insult_unconfirmed', { attempt });
      }

      if (auth.status === 'STOP') {
        if (typeof auth.action !== 'string' || !STOP_ACTIONS.has(auth.action)
          || !Array.isArray(auth.codes) || auth.codes.length > 8
          || !auth.codes.every((c) => typeof c === 'string' && CODE_RE.test(c))) return stopped('gate_error', { attempt });
      }
      if (auth.status === 'STOP' && auth.action === 'REWRITE') {
        rewriteHint = auth.codes.filter((c) => c === 'TONE');
        if (!rewriteHint.length) rewriteHint = ['TONE'];
        if (attempt < 2) continue; // 桥自己计次：初次 + 两次重写机会
        return stopped('rewrite_limit_exhausted', { attempt });
      }
      if (auth.status === 'STOP' && auth.action === 'SILENCE') return stopped('silence', { attempt });
      if (auth.status === 'STOP' && auth.action === 'REFUSE_AND_NOTIFY_OWNER') {
        try { await notifyOwner({ kind: 'EXTERNAL_REFUSAL_NOTIFY', threadRef: threadAlias(threadKey), attempt, codes: [...auth.codes] }); } catch { /* 通知失败不影响对外静默 */ }
        return stopped('refused_notified_owner', { attempt });
      }
      // BLOCKED / REJECTED / 其他任何状态：零发送，只记录固定枚举码。
      const detail = safeReason(auth.reason ?? (auth.status === 'BLOCKED' ? 'blocked' : 'rejected'));
      const gateStatus = auth.status === 'BLOCKED' ? 'BLOCKED' : 'REJECTED';
      // 仅「纯输出格式/契约错误」允许有界修复：不消费令牌、不发送、不写 assistant 流水，总模型调用仍受 attempt<=2 限制（最多3次）。
      if (auth.status === 'REJECTED' && typeof auth.reason === 'string' && FORMAT_RETRY_REASONS.has(auth.reason) && attempt < 2) {
        rewriteHint = [];
        logSafe('external_format_retry', safeReason(auth.reason) + '_attempt_' + attempt);
        continue;
      }
      logSafe('external_blocked', gateStatus + ':' + detail);
      return stopped('gate_blocked', { gateStatus, detail, attempt });
    }
    return stopped('rewrite_limit_exhausted', { attempt: 2 });
  }

  /** 完整异常边界：任何意外同步/异步异常都映射为固定 STOPPED；绝不重试或自动重发。 */
  async function handle(args) {
    const cls = args && args.classification;
    const key = cls && typeof cls === 'object' ? canonicalTargetId({ botLoginQq: cls.botLoginQq, scope: cls.scope, targetId: cls.targetId, peerId: cls.peerId }) : null;
    if (!key) {
      try { return await handleCore(args); } catch { return stopped('internal_error'); }
    }
    const prev = threadQueues.get(key) ?? Promise.resolve();
    let release;
    const gateP = new Promise((resolve) => { release = resolve; });
    const queued = prev.then(() => gateP);
    threadQueues.set(key, queued);
    await prev.catch(() => { });
    try { return await handleCore(args); } catch { return stopped('internal_error'); }
    finally { release(); if (threadQueues.get(key) === queued) threadQueues.delete(key); }
  }

  /** 仅调试/测试：返回该外部线程历史副本。 */
  function historyOf(threadKey) {
    if (dialogueStore) { try { return dialogueStore.getHistory(threadKey, { limit: 100, maxChars: 100000 }); } catch { return []; } }
    return (threads.get(threadKey) ?? []).map((m) => ({ ...m }));
  }

  return frozen({ handle, clearThread, historyOf });
}
