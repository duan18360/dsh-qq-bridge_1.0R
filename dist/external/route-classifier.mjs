// 对外交流 · 入站路由分类（纯函数，无 IO）
// 唯一的信任规则：只有「平台私聊 + 对端固定 QQ 号 === adminQq（所有者的大号）+ 机器人登录号匹配」才是 OWNER_PRIVATE。
// 其他私聊、所有群聊一律 EXTERNAL；任何字段缺失/异常一律 STOP，绝不回退到旧 AgentRpcHandler。

export const ROUTE = Object.freeze({
  OWNER_PRIVATE: 'OWNER_PRIVATE',
  EXTERNAL_PRIVATE: 'EXTERNAL_PRIVATE',
  EXTERNAL_GROUP: 'EXTERNAL_GROUP',
  STOP: 'STOP',
});

function isPositiveInt(v) { return Number.isSafeInteger(v) && v > 0; }
function frozen(o) { return Object.freeze(o); }

/**
 * @param {any} evt OneBot message 事件
 * @param {{adminQq:number, botLoginQq:number}} opts adminQq 与 botLoginQq 均必填正整数；evt.self_id 必须等于 botLoginQq
 */
export function classifyInbound(evt, opts = {}) {
  const adminQq = opts?.adminQq;
  if (!isPositiveInt(adminQq)) return frozen({ route: ROUTE.STOP, reason: 'admin_not_configured' });
  if (!evt || typeof evt !== 'object') return frozen({ route: ROUTE.STOP, reason: 'event_invalid' });
  if (evt.post_type !== 'message') return frozen({ route: ROUTE.STOP, reason: 'not_message' });
  if (!isPositiveInt(evt.user_id)) return frozen({ route: ROUTE.STOP, reason: 'sender_invalid' });
  // 登录机器人号是信任判据的一部分：缺失、非法或事件 self_id 不匹配一律 STOP，绝不降级放行 OWNER。
  if (!isPositiveInt(opts.botLoginQq)) return frozen({ route: ROUTE.STOP, reason: 'bot_login_invalid' });
  if (evt.self_id !== opts.botLoginQq) return frozen({ route: ROUTE.STOP, reason: 'bot_account_mismatch' });
  const fromAdmin = evt.user_id === adminQq;
  const botLoginQq = opts.botLoginQq;
  if (evt.message_type === 'private') {
    if (fromAdmin) {
      return frozen({ route: ROUTE.OWNER_PRIVATE, scope: 'private', targetId: adminQq, peerId: adminQq, risk: 'owner', botLoginQq });
    }
    return frozen({ route: ROUTE.EXTERNAL_PRIVATE, scope: 'private', targetId: evt.user_id, peerId: evt.user_id, risk: 'external_normal', botLoginQq });
  }
  if (evt.message_type === 'group') {
    if (!isPositiveInt(evt.group_id)) return frozen({ route: ROUTE.STOP, reason: 'group_invalid' });
    // 即使发送者是所有者的大号，群聊的输出目的地也是群，不是他的私聊 → 必须按对外。
    return frozen({ route: ROUTE.EXTERNAL_GROUP, scope: 'group', targetId: evt.group_id, peerId: evt.user_id, risk: 'external_high', botLoginQq });
  }
  return frozen({ route: ROUTE.STOP, reason: 'message_type_unknown' });
}

/** 规范化目的地写入闸门 targetId：把平台/机器人账号/范围/目标/对端都纳进去，防同号跨线程混用。 */
export function canonicalTargetId({ botLoginQq, scope, targetId, peerId }) {
  if (!isPositiveInt(targetId) || !isPositiveInt(peerId)) return null;
  if (!isPositiveInt(botLoginQq)) return null; // 机器人登录号无效时拒绝，不再写出 onebot:0:... 的目标
  const bot = botLoginQq;
  if (scope !== 'private' && scope !== 'group') return null;
  return `onebot:${bot}:${scope}:${targetId}:peer:${peerId}`;
}
