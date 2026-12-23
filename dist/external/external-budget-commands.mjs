// 预算/限速的主号 QQ 指令解析与回执格式化（只读/改预算文件，不触碰聊天原文）。
import { createBudgetStore, DEFAULT_BUDGET } from './external-budget.mjs';
function frozen(o) { return Object.freeze(o); }
function parsePeer(v) { if (typeof v !== 'string' || !/^\d{5,15}$/.test(v)) return null; const n = Number(v); return Number.isSafeInteger(n) && n > 0 ? n : null; }
function parseDuration(num, unit) {
  const n = Number(num); if (!Number.isSafeInteger(n) || n <= 0) return null;
  const mult = unit === '秒' ? 1000 : unit === '分钟' ? 60_000 : 3_600_000;
  const ms = n * mult; return Number.isSafeInteger(ms) && ms > 0 ? ms : null;
}
function fmtDuration(ms) {
  if (ms % 3_600_000 === 0) return (ms / 3_600_000) + '小时';
  if (ms % 60_000 === 0) return (ms / 60_000) + '分钟';
  if (ms % 1000 === 0) return (ms / 1000) + '秒';
  return ms + '毫秒';
}
function fmtNum(n) { return Number.isFinite(n) ? Number(n).toLocaleString('en-US') : String(n); }
const FIELD_LABEL = {
  rateLimitEnabled: '限速开关', rateWindowMs: '限速窗口', rateMaxReplies: '窗口内回合数', dailyReplyLimit: '每日回合上限',
  dailyFriendTokenLimit: '每好友每日token', dailyGlobalTokenLimit: '全局每日token', dailyTokenLimit: '每日token上限',
};

/** 解析「对外 …」去掉前缀后的预算相关指令；不是预算指令返回 null。 */
export function parseBudgetCommand(rest) {
  if (typeof rest !== 'string') return null;
  const s = rest.trim();
  if (s === '额度' || s === '预算' || s === '限额') return frozen({ kind: 'budget_status' });
  if (s === '恢复' || s === '解除硬停') return frozen({ kind: 'budget_resume' });
  let x;
  if ((x = s.match(/^额度(?:\s+(\d+))?$/))) {
    if (x[1] !== undefined) { const peer = parsePeer(x[1]); if (!peer) return frozen({ kind: 'budget_invalid' }); return frozen({ kind: 'budget_status', peer }); }
    return frozen({ kind: 'budget_status' });
  }
  if ((x = s.match(/^额度\s*恢复默认(?:\s+(\d+))?$/))) {
    if (x[1] !== undefined) { const peer = parsePeer(x[1]); if (!peer) return frozen({ kind: 'budget_invalid' }); return frozen({ kind: 'budget_clear_all', peer }); }
    return frozen({ kind: 'budget_clear_all' });
  }
  if ((x = s.match(/^用量(?:\s+(\d+))?$/))) {
    if (x[1] !== undefined) { const peer = parsePeer(x[1]); if (!peer) return frozen({ kind: 'budget_invalid' }); return frozen({ kind: 'budget_usage', peer }); }
    return frozen({ kind: 'budget_usage' });
  }
  // ── 限速：全局默认开关/窗口/回合，或指定好友 ──
  if ((x = s.match(/^限速\s+(?:全局\s+)?(开|关)$/))) return frozen({ kind: 'budget_limit', scope: 'global', patch: { rateLimitEnabled: x[1] === '开' }, summary: `今日全局默认限速${x[1]}` });
  if ((x = s.match(/^限速\s+(?:全局\s+)?默认$/))) return frozen({ kind: 'budget_clear_fields', scope: 'global', fields: ['rateLimitEnabled', 'rateWindowMs', 'rateMaxReplies'], summary: '全局今日限速恢复默认' });
  if ((x = s.match(/^限速\s+(?:全局\s+)?(\d+)(秒|分钟|小时)\s+(\d+)$/))) {
    const ms = parseDuration(x[1], x[2]); const replies = Number(x[3]);
    if (!ms || !Number.isSafeInteger(replies) || replies <= 0) return frozen({ kind: 'budget_invalid' });
    return frozen({ kind: 'budget_limit', scope: 'global', patch: { rateLimitEnabled: true, rateWindowMs: ms, rateMaxReplies: replies }, summary: `今日全局默认限速：每 ${fmtDuration(ms)} 最多 ${replies} 个回复回合` });
  }
  if ((x = s.match(/^限速\s+(\d{5,15})\s+(开|关)$/))) {
    const peer = parsePeer(x[1]); if (!peer) return frozen({ kind: 'budget_invalid' });
    return frozen({ kind: 'budget_limit', scope: 'friend', peer, patch: { rateLimitEnabled: x[2] === '开' }, summary: `今天 QQ ${peer} 的限速${x[2]}` });
  }
  if ((x = s.match(/^限速\s+(\d{5,15})\s+默认$/))) {
    const peer = parsePeer(x[1]); if (!peer) return frozen({ kind: 'budget_invalid' });
    return frozen({ kind: 'budget_clear_fields', scope: 'friend', peer, fields: ['rateLimitEnabled', 'rateWindowMs', 'rateMaxReplies'], summary: `QQ ${peer} 的今日限速恢复默认` });
  }
  if ((x = s.match(/^限速\s+(\d{5,15})\s+(\d+)(秒|分钟|小时)\s+(\d+)$/))) {
    const peer = parsePeer(x[1]); const ms = parseDuration(x[2], x[3]); const replies = Number(x[4]);
    if (!peer || !ms || !Number.isSafeInteger(replies) || replies <= 0) return frozen({ kind: 'budget_invalid' });
    return frozen({ kind: 'budget_limit', scope: 'friend', peer, patch: { rateLimitEnabled: true, rateWindowMs: ms, rateMaxReplies: replies }, summary: `今天 QQ ${peer} 限速：每 ${fmtDuration(ms)} 最多 ${replies} 个回复回合` });
  }
  // ── 上限：全局默认（token/回合/好友token），或指定好友（token/回合） ──
  if ((x = s.match(/^上限\s+全局\s+token\s+(\d+)$/i))) {
    const n = Number(x[1]); if (!Number.isSafeInteger(n)) return frozen({ kind: 'budget_invalid' });
    return frozen({ kind: 'budget_cap', scope: 'global', patch: { dailyGlobalTokenLimit: n }, summary: `今日全局每日 token 上限 ${fmtNum(n)}` });
  }
  if ((x = s.match(/^上限\s+全局\s+回合\s+(\d+)$/))) {
    const n = Number(x[1]); if (!Number.isSafeInteger(n)) return frozen({ kind: 'budget_invalid' });
    return frozen({ kind: 'budget_cap', scope: 'global', patch: { dailyReplyLimit: n }, summary: `今日全局每好友每日回合上限默认 ${n}` });
  }
  if ((x = s.match(/^上限\s+全局\s+(?:好友token|每好友token)\s+(\d+)$/i))) {
    const n = Number(x[1]); if (!Number.isSafeInteger(n)) return frozen({ kind: 'budget_invalid' });
    return frozen({ kind: 'budget_cap', scope: 'global', patch: { dailyFriendTokenLimit: n }, summary: `今日全局每好友每日 token 上限默认 ${fmtNum(n)}` });
  }
  if (s.match(/^上限\s+全局\s+默认$/)) return frozen({ kind: 'budget_clear_fields', scope: 'global', fields: ['dailyGlobalTokenLimit', 'dailyFriendTokenLimit', 'dailyReplyLimit'], summary: '全局今日上限恢复默认' });
  if (s.match(/^上限\s+全局\s+(?:token|好友token|每好友token)\s+(?:不限|unlimited|无限)$/i)) return frozen({ kind: 'budget_cap_invalid', reason: 'global_unlimited_forbidden' });
  if ((x = s.match(/^上限\s+(\d{5,15})\s+token\s+(\S+)$/i))) {
    const peer = parsePeer(x[1]); if (!peer) return frozen({ kind: 'budget_invalid' });
    let val;
    if (/^(不限|无限|unlimited|null)$/i.test(x[2])) val = null;
    else if (/^\d+$/.test(x[2])) { val = Number(x[2]); if (!Number.isSafeInteger(val)) return frozen({ kind: 'budget_invalid' }); }
    else return frozen({ kind: 'budget_invalid' });
    return frozen({ kind: 'budget_cap', scope: 'friend', peer, patch: { dailyTokenLimit: val }, summary: val === null ? `今天 QQ ${peer} 的每日 token 上限设为不限（仍受全局 ${fmtNum(DEFAULT_BUDGET.dailyGlobalTokenLimit)}(可调) 硬顶约束）` : `今天 QQ ${peer} 每日 token 上限 ${fmtNum(val)}` });
  }
  if ((x = s.match(/^上限\s+(\d{5,15})\s+回合\s+(\S+)$/))) {
    const peer = parsePeer(x[1]); if (!peer) return frozen({ kind: 'budget_invalid' });
    if (/^(不限|无限|unlimited|null)$/i.test(x[2])) return frozen({ kind: 'budget_cap_invalid', reason: 'daily_rounds_no_unlimited' });
    const n = Number(x[2]); if (!Number.isSafeInteger(n)) return frozen({ kind: 'budget_invalid' });
    return frozen({ kind: 'budget_cap', scope: 'friend', peer, patch: { dailyReplyLimit: n }, summary: `今天 QQ ${peer} 每日回合上限 ${n}` });
  }
  if ((x = s.match(/^上限\s+(\d{5,15})\s+默认$/))) {
    const peer = parsePeer(x[1]); if (!peer) return frozen({ kind: 'budget_invalid' });
    return frozen({ kind: 'budget_clear_fields', scope: 'friend', peer, fields: ['dailyTokenLimit', 'dailyReplyLimit'], summary: `QQ ${peer} 的今日上限恢复默认` });
  }
  if (/^(限速|上限|额度|预算|用量|恢复)(?=$|\s)/.test(s)) return frozen({ kind: 'budget_invalid' });
  return null;
}

function reasonText(reason) {
  if (reason === 'out_of_range') return '数值超出范围：窗口 1 分钟~24 小时、每窗 1~100 回合、每日回合 1~500、token 为正整数且不超过硬护栏';
  if (reason === 'persist_failed') return '保存限额设置失败，这次没有生效';
  if (reason === 'lock_failed') return '设置被占用，这次没改成，稍后再试一次';
  if (reason === 'invalid_field' || reason === 'invalid_patch' || reason === 'invalid_value') return '参数不合法';
  return '这次没有生效：' + String(reason || 'unknown');
}
function overrideSummary(ov) {
  const parts = [];
  const g = ov.global || {};
  if ('rateLimitEnabled' in g) parts.push('全局限速' + (g.rateLimitEnabled ? '开' : '关'));
  if ('rateWindowMs' in g || 'rateMaxReplies' in g) parts.push(`全局 ${g.rateWindowMs ? fmtDuration(g.rateWindowMs) : '窗口未改'} / ${g.rateMaxReplies ?? '?'}回合`);
  if ('dailyReplyLimit' in g) parts.push('全局每好友回合' + g.dailyReplyLimit);
  if ('dailyFriendTokenLimit' in g) parts.push('全局每好友token ' + fmtNum(g.dailyFriendTokenLimit));
  if ('dailyGlobalTokenLimit' in g) parts.push('全局token ' + fmtNum(g.dailyGlobalTokenLimit));
  const friends = Object.entries(ov.friends || {});
  const fparts = [];
  for (const [qq, f] of friends.slice(0, 8)) fparts.push(`${qq}{${Object.entries(f).map(([k, v]) => FIELD_LABEL[k] + '=' + (k === 'rateLimitEnabled' ? (v ? '开' : '关') : k === 'rateWindowMs' ? fmtDuration(v) : v === null ? '不限' : fmtNum(v))).join(',')}}`);
  const lines = [];
  lines.push(parts.length ? '全局今日覆盖：' + parts.join('；') : '全局今日覆盖：无（用默认）');
  lines.push(fparts.length ? '好友今日覆盖：' + fparts.join('；') + (friends.length > 8 ? ` 等${friends.length}人` : '') : '好友今日覆盖：无');
  return lines;
}
function formatBudgetStatus(budget, peer = null, pre = null) {
  const q = pre || budget.query(peer);
  if (q.corrupted) {
    const kind = q.reason === 'budget_policy_corrupt' ? '策略文件损坏（budget-defaults.json 或今日覆盖文件不可读/格式错误）' : q.reason === 'lock_failed' ? '预算账本锁暂不可用' : '账本状态损坏';
    return `【对外额度】${q.dayKey}\n⚠ 预算${kind}，对外已 fail-closed 暂不放行新回合；请先修复 runtime 预算文件/锁（普通设置命令不会静默覆盖损坏文件）。`;
  }
  const d = q.defaults; const g = { ...d, ...q.overrides.global };
  if (peer !== null && peer !== undefined) {
    const e = q.effective; const u = q.usage.friends[String(peer)] || { tokens: 0, calls: 0, rounds: 0 };
    const lines = [
      `【对外额度】${peer} · ${q.dayKey}（今日覆盖零点失效）`,
      `生效限速：${e.rateLimitEnabled ? `开，每 ${fmtDuration(e.rateWindowMs)} 最多 ${e.rateMaxReplies} 个回复回合` : '关'}`,
      `每日回合：已用 ${u.rounds} / 上限 ${e.dailyReplyLimit}`,
      `每日token：已用 ${fmtNum(u.tokens)} / ${e.friendTokenLimit === null ? '不限（仍受全局硬顶约束）' : '上限 ' + fmtNum(e.friendTokenLimit)}`,
      `全局今日token：已用 ${fmtNum(q.usage.global.tokens)} / 上限 ${fmtNum(e.globalTokenLimit)}`,
      `硬停锁：${q.hardStop.locked ? '已锁定（' + q.hardStop.reason + '）' : '未锁'}`,
    ];
    const f = q.overrides.friends[String(peer)] || {}; lines.push(Object.keys(f).length ? '今日好友覆盖：' + JSON.stringify(f) : '今日好友覆盖：无');
    return lines.join('\n');
  }
  const maxLimit = g.dailyGlobalTokenLimit; const used = q.usage.global;
  const pct = maxLimit > 0 ? Math.round((used.tokens / maxLimit) * 100) : 0;
  const lines = [
    `【对外额度】${q.dayKey}（北京时间，今日覆盖零点自动失效）`,
    `默认：限速${d.rateLimitEnabled ? '开' : '关'}（每 ${fmtDuration(d.rateWindowMs)} 最多 ${d.rateMaxReplies} 回合/好友）；每日回合 ${d.dailyReplyLimit}/好友；每日token ${fmtNum(d.dailyFriendTokenLimit)}/好友；全局 ${fmtNum(d.dailyGlobalTokenLimit)}`,
    ...overrideSummary(q.overrides),
    `今日已用：全局 ${fmtNum(used.tokens)} / ${fmtNum(maxLimit)} token（${pct}%），回合 ${used.rounds}，调用 ${used.calls}`,
    `硬停锁：${q.hardStop.locked ? '已锁定（' + q.hardStop.reason + '）；发「对外 恢复」按剩余额度解锁' : '未锁'}`,
    '调整只影响今天；发「对外 上限/限速 …」查看帮助',
  ];
  return lines.join('\n');
}
function formatUsage(budget, peer = null, pre = null) {
  const q = pre || budget.query(peer);
  if (q.corrupted) return `【对外用量】${q.dayKey}\n⚠ 预算${q.reason === 'budget_policy_corrupt' ? '策略文件损坏' : q.reason === 'lock_failed' ? '账本锁暂不可用' : '账本状态损坏'}，当前无法给出可信用量。`;
  if (peer !== null && peer !== undefined) {
    const u = q.usage.friends[String(peer)] || { tokens: 0, calls: 0, rounds: 0 };
    return `【对外用量】${peer} · ${q.dayKey}\n已用 token：${fmtNum(u.tokens)}｜回复回合：${u.rounds}｜模型调用：${u.calls}`;
  }
  const list = Object.entries(q.usage.friends).filter(([, u]) => u.calls > 0 || u.tokens > 0 || u.rounds > 0).sort((a, b) => b[1].tokens - a[1].tokens);
  const lines = [`【对外用量】${q.dayKey}`, `全局：${fmtNum(q.usage.global.tokens)} token｜回复回合 ${q.usage.global.rounds}｜模型调用 ${q.usage.global.calls}`];
  if (list.length) lines.push('各好友：' + list.slice(0, 12).map(([qq, u]) => `${qq} ${fmtNum(u.tokens)} token/${u.rounds} 回合/${u.calls} 次`).join('；') + (list.length > 12 ? ` 等${list.length}人` : ''));
  else lines.push('各好友：今天还没有外部模型调用');
  lines.push(`硬停锁：${q.hardStop.locked ? '已锁定（' + q.hardStop.reason + '）' : '未锁'}`);
  return lines.join('\n');
}

/** 执行预算指令；replyOwner 只把回执发给主号。 */
export async function runBudgetCommand({ root, budget = null, cmd, replyOwner, isManageable = () => true, audit = () => {}, log = () => {} } = {}) {
  let store = budget; let ownStore = false;
  const getStore = () => { if (!store) { store = createBudgetStore({ root }); ownStore = true; } return store; };
  const reply = async (text) => { try { await replyOwner(text); } catch { /* 回执失败不影响审计 */ } };
  try {
    const b = getStore();
    if (cmd.kind === 'budget_status') {
      log('external_control_budget_status');
      await reply(formatBudgetStatus(b, cmd.peer !== undefined ? cmd.peer : null)); audit(true, false);
      return frozen({ status: 'OWNER_CONTROL', action: 'budget_status', ok: true });
    }
    if (cmd.kind === 'budget_usage') {
      log('external_control_budget_usage');
      await reply(formatUsage(b, cmd.peer !== undefined ? cmd.peer : null)); audit(true, false);
      return frozen({ status: 'OWNER_CONTROL', action: 'budget_usage', ok: true });
    }
    if (cmd.kind === 'budget_invalid') {
      log('external_control_budget_invalid');
      await reply('额度指令没看懂～可用：对外 额度 [QQ号]｜对外 用量 [QQ号]｜对外 限速 开|关｜对外 限速 [全局] 3分钟 8｜对外 限速 <QQ号> 关|2分钟 10|默认｜对外 上限 全局 token 200000｜对外 上限 <QQ号> token 50000|回合 50|默认｜对外 额度 恢复默认 [QQ号]｜对外 恢复');
      audit(false, false, 'invalid'); return frozen({ status: 'OWNER_CONTROL', action: 'budget_invalid', ok: false });
    }
    if (cmd.kind === 'budget_cap_invalid') {
      const text = cmd.reason === 'global_unlimited_forbidden' ? '全局每日 token 上限不允许设为不限（必须保留硬顶）；好友 token 可不限但始终受全局硬顶约束。' : '每日回复回合上限不允许设为不限（每日回合范围 1~500）。';
      log('external_control_budget_invalid'); await reply(text); audit(false, false, cmd.reason);
      return frozen({ status: 'OWNER_CONTROL', action: 'budget_cap', ok: false, reason: cmd.reason });
    }
    if (cmd.kind === 'budget_limit' || cmd.kind === 'budget_cap') {
      if (!cmd.scope || (cmd.scope !== 'global' && cmd.scope !== 'friend')) { await reply('参数不合法'); audit(false, false, 'invalid_scope'); return frozen({ status: 'OWNER_CONTROL', action: cmd.kind, ok: false, reason: 'invalid_scope' }); }
      const peer = cmd.scope === 'friend' ? cmd.peer : null;
      if (cmd.scope === 'friend' && !isManageable(peer)) { await reply('这个号码不能作为对外好友哦。'); audit(false, false, 'bad_peer'); return frozen({ status: 'OWNER_CONTROL', action: cmd.kind, ok: false, reason: 'bad_peer' }); }
      const res = b.setOverride({ peer, patch: cmd.patch });
      if (!res.ok) { await reply(reasonText(res.reason)); audit(false, false, res.reason); return frozen({ status: 'OWNER_CONTROL', action: cmd.kind, ok: false, reason: res.reason }); }
      log(cmd.kind === 'budget_limit' ? 'external_control_budget_limit' : 'external_control_budget_cap');
      const safeSummary = typeof cmd.summary === 'string' ? cmd.summary.replace(/[\r\n\x00-\x1f]/g, ' ').slice(0, 160) : '限额设置已更新';
      await reply(`好，${safeSummary}（仅今天生效，北京时间零点自动回默认）。`);
      audit(true, !!res.changed); return frozen({ status: 'OWNER_CONTROL', action: cmd.kind, ok: true, changed: res.changed });
    }
    if (cmd.kind === 'budget_clear_fields') {
      if (cmd.scope !== 'global' && cmd.scope !== 'friend') { await reply('参数不合法'); audit(false, false, 'invalid_scope'); return frozen({ status: 'OWNER_CONTROL', action: cmd.kind, ok: false, reason: 'invalid_scope' }); }
      const peer = cmd.scope === 'friend' ? cmd.peer : null;
      if (cmd.scope === 'friend' && !isManageable(peer)) { await reply('这个号码不能作为对外好友哦。'); audit(false, false, 'bad_peer'); return frozen({ status: 'OWNER_CONTROL', action: cmd.kind, ok: false, reason: 'bad_peer' }); }
      const res = b.clearOverride({ peer, fields: cmd.fields });
      if (!res.ok) { await reply(reasonText(res.reason)); audit(false, false, res.reason); return frozen({ status: 'OWNER_CONTROL', action: cmd.kind, ok: false, reason: res.reason }); }
      log('external_control_budget_clear');
      const safeClearSummary = typeof cmd.summary === 'string' ? cmd.summary.replace(/[\r\n\x00-\x1f]/g, ' ').slice(0, 120) : '对应字段已恢复默认';
      await reply(`好，${safeClearSummary}${res.changed ? '' : '（本来就没有覆盖）'}。`);
      audit(true, !!res.changed); return frozen({ status: 'OWNER_CONTROL', action: cmd.kind, ok: true, changed: res.changed });
    }
    if (cmd.kind === 'budget_clear_all') {
      if (cmd.peer !== undefined && !isManageable(cmd.peer)) { await reply('这个号码不能作为对外好友哦。'); audit(false, false, 'bad_peer'); return frozen({ status: 'OWNER_CONTROL', action: cmd.kind, ok: false, reason: 'bad_peer' }); }
      const res = cmd.peer !== undefined ? b.clearOverride({ peer: cmd.peer }) : b.clearAllOverrides();
      if (!res.ok) { await reply(reasonText(res.reason)); audit(false, false, res.reason); return frozen({ status: 'OWNER_CONTROL', action: cmd.kind, ok: false, reason: res.reason }); }
      log('external_control_budget_clear');
      await reply(cmd.peer !== undefined ? `好，已清除 QQ ${cmd.peer} 今天的全部限额覆盖（用量不清）。` : '好，已清除今天所有限额覆盖（全局+好友），用量和硬停锁没有清，新消息按默认限额执行。');
      audit(true, !!res.changed); return frozen({ status: 'OWNER_CONTROL', action: cmd.kind, ok: true, changed: res.changed });
    }
    if (cmd.kind === 'budget_resume') {
      const res = b.resumeHardStop();
      log('external_control_budget_resume');
      if (res.ok) {
        await reply(res.changed ? '好，全局硬停已解除，继续按今天的限额回复（用量没有清零）。' : '现在没有被硬停锁定，不需要恢复。');
        audit(true, !!res.changed); return frozen({ status: 'OWNER_CONTROL', action: 'budget_resume', ok: true, changed: !!res.changed });
      }
      if (res.reason === 'still_over_limit') {
        await reply(`还不能恢复：今日 token 已用 ${fmtNum(res.used)} / 上限 ${fmtNum(res.limit)}，仍超限。请先用「对外 上限 全局 token <更高值>」调高额度再发「对外 恢复」。`);
        audit(false, false, 'still_over_limit'); return frozen({ status: 'OWNER_CONTROL', action: 'budget_resume', ok: false, reason: 'still_over_limit' });
      }
      await reply(reasonText(res.reason)); audit(false, false, res.reason); return frozen({ status: 'OWNER_CONTROL', action: 'budget_resume', ok: false, reason: res.reason });
    }
    return frozen({ status: 'OWNER_CONTROL', action: 'budget_invalid', ok: false });
  } catch {
    log('external_control_budget_exception'); audit(false, false, 'exception');
    await reply('预算设置处理失败，这次没有生效。');
    return frozen({ status: 'OWNER_CONTROL', action: cmd && cmd.kind || 'budget_unknown', ok: false, reason: 'internal_error' });
  }
}

// ── CLI（harness 侧）：查看/改长期默认/改今日覆盖/恢复 ──
function parseCliValue(value, field, allowNull) {
  if (allowNull && /^(null|none|unlimited|不限|无限)$/i.test(String(value))) return { ok: true, value: null };
  if (field === 'rateLimitEnabled') { if (/^(true|on|1|开)$/i.test(String(value))) return { ok: true, value: true }; if (/^(false|off|0|关)$/i.test(String(value))) return { ok: true, value: false }; return { ok: false }; }
  if (!/^\d+$/.test(String(value))) return { ok: false };
  const n = Number(value); return Number.isSafeInteger(n) ? { ok: true, value: n } : { ok: false };
}
export function runBudgetCli({ argv, root, budget = null } = {}) {
  const [sub, a1, a2, a3] = argv;
  const b = budget || createBudgetStore({ root });
  if (!sub || sub === 'status') {
    const peer = a1 !== undefined ? parsePeer(a1) : null; if (a1 !== undefined && !peer) return { exitCode: 2, result: { ok: false, error: 'invalid peer' } };
    const q = b.query(peer); return { exitCode: 0, result: { ok: !q.corrupted, corrupted: !!q.corrupted, reason: q.reason, dayKey: q.dayKey, ...(peer ? { peer, effective: q.effective, usage: q.usage.friends[String(peer)] || { tokens: 0, rounds: 0, calls: 0 } } : { defaults: q.defaults }), overrides: q.overrides, usage: q.usage, hardStop: q.hardStop, text: formatBudgetStatus(b, peer, q) } };
  }
  if (sub === 'usage') {
    const peer = a1 !== undefined ? parsePeer(a1) : null; if (a1 !== undefined && !peer) return { exitCode: 2, result: { ok: false, error: 'invalid peer' } };
    const q = b.query(peer); return { exitCode: 0, result: { ok: !q.corrupted, corrupted: !!q.corrupted, reason: q.reason, dayKey: q.dayKey, usage: q.usage, hardStop: q.hardStop, text: formatUsage(b, peer, q) } };
  }
  if (sub === 'defaults') { try { return { exitCode: 0, result: { ok: true, defaults: b.getDefaults() } }; } catch { return { exitCode: 1, result: { ok: false, error: 'budget_policy_corrupt' } }; } }
  if (sub === 'set-default') {
    if (!a1 || a2 === undefined) return { exitCode: 2, result: { ok: false, error: 'usage: budget set-default <field> <value>' } };
    const pv = parseCliValue(a2, a1, false); if (!pv.ok) return { exitCode: 2, result: { ok: false, error: 'invalid value' } };
    const res = b.setDefaults({ [a1]: pv.value }); return { exitCode: res.ok ? 0 : 1, result: res };
  }
  if (sub === 'set') {
    if (!a1 || !a2 || a3 === undefined) return { exitCode: 2, result: { ok: false, error: 'usage: budget set <global|qq> <field> <value>' } };
    const isGlobal = a1 === 'global' || a1 === '全局'; const peer = isGlobal ? null : parsePeer(a1); if (!isGlobal && !peer) return { exitCode: 2, result: { ok: false, error: 'invalid target' } };
    const field = a2; const allowNull = !isGlobal && field === 'dailyTokenLimit';
    const pv = parseCliValue(a3, field, allowNull); if (!pv.ok) return { exitCode: 2, result: { ok: false, error: 'invalid value' } };
    const res = b.setOverride({ peer, patch: { [field]: pv.value } }); return { exitCode: res.ok ? 0 : 1, result: res };
  }
  if (sub === 'clear') {
    if (!a1) return { exitCode: 2, result: { ok: false, error: 'usage: budget clear <global|qq> [field]' } };
    const isGlobal = a1 === 'global' || a1 === '全局'; const peer = isGlobal ? null : parsePeer(a1); if (!isGlobal && !peer) return { exitCode: 2, result: { ok: false, error: 'invalid target' } };
    const res = b.clearOverride({ peer, fields: a2 ? [a2] : null }); return { exitCode: res.ok ? 0 : 1, result: res };
  }
  if (sub === 'clear-all') {
    if (a1) { const peer = parsePeer(a1); if (!peer) return { exitCode: 2, result: { ok: false, error: 'invalid peer' } }; const res = b.clearOverride({ peer }); return { exitCode: res.ok ? 0 : 1, result: res }; }
    const res = b.clearAllOverrides(); return { exitCode: res.ok ? 0 : 1, result: res };
  }
  if (sub === 'resume') { const res = b.resumeHardStop(); return { exitCode: res.ok ? 0 : 1, result: res }; }
  return { exitCode: 2, result: { ok: false, error: 'usage: budget [status [qq]|usage [qq]|defaults|set-default <field> <value>|set <global|qq> <field> <value>|clear <global|qq> [field]|clear-all [qq]|resume]' } };
}
