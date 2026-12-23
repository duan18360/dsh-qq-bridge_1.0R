// 对外交流 · 已批准消息的唯一发送顺序（纯逻辑，transport 由桥注入）
// 只接受闸门 consume 成功返回的冻结结果 {ok:true,text,stickers:[{id,fileName,data,...}]}。
// 文字先发；文字失败/抛错则贴纸一张不发。文字成功后逐张发贴纸（直接用核验过的 data 字节，不读磁盘）；
// 贴纸失败保留已发文字，不自动重试、改写或发送错误话术。发送端不得使用模型给的任意字符串。

import { createHash } from 'node:crypto';
import { claimApprovedConsumption } from './constitution-gate.mjs';
const EXT_MIME = Object.freeze({ '.png': 'png', '.jpg': 'jpeg', '.jpeg': 'jpeg', '.gif': 'gif', '.webp': 'webp' });
const MAX_STICKER_BYTES = 20 * 1024 * 1024;

function failClosed(status, extra = {}) { return Object.freeze({ status, textSent: false, stickersSent: Object.freeze([]), ...extra }); }

/** 把一张已核验贴纸的字节编码成 OneBot CQ 图片码；不使用文件名/路径拼协议。 */
export function stickerToCqImage(sticker) {
  if (!sticker || typeof sticker !== 'object') return null;
  if (typeof sticker.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(sticker.id)) return null;
  if (typeof sticker.fileName !== 'string') return null;
  const dot = sticker.fileName.lastIndexOf('.');
  const ext = dot >= 0 ? sticker.fileName.slice(dot).toLowerCase() : '';
  const mime = EXT_MIME[ext];
  if (!mime) return null;
  const data = sticker.data;
  if (!Buffer.isBuffer(data) || data.length <= 0 || data.length > MAX_STICKER_BYTES) return null;
  // 必须携带 64 位十六进制的 sha256，并在发送前按当前字节重新核验：防冻结对象内的 Buffer 被调用方改写；
  // 没有摘要或摘要格式不对的贴纸一律拒绝，不再允许“无摘要就跳过校验”。
  if (typeof sticker.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sticker.sha256)) return null;
  const actual = createHash('sha256').update(data).digest('hex');
  if (actual !== sticker.sha256) return null;
  return `[CQ:image,file=base64://${data.toString('base64')}]`;
}

/**
 * @param {any} consumption gate.consume 的返回值
 * @param {{targetId:string, sendText:(targetId:string,text:string)=>any|Promise<any>, sendImage:(targetId:string,cq:string)=>any|Promise<any>}} transport
 *   sendText/sendImage 失败时应 reject/throw；返回 false 也按失败处理；返回 undefined 或其他值按成功。
 */
export async function deliverApproved(consumption, transport) {
  if (!consumption || typeof consumption !== 'object' || consumption.ok !== true) return failClosed('NOT_APPROVED');
  const targetId = transport?.targetId;
  if (typeof targetId !== 'string' || !targetId) return failClosed('BAD_TARGET');
  if (typeof transport.sendText !== 'function' || typeof transport.sendImage !== 'function') return failClosed('BAD_TRANSPORT');
  const text = consumption.text;
  if (typeof text !== 'string' || text.trim().length === 0) return failClosed('BAD_TEXT');
  const stickers = consumption.stickers ?? [];
  if (!Array.isArray(stickers)) return failClosed('BAD_STICKERS');
  const cqImages = [];
  for (const s of stickers) {
    const cq = stickerToCqImage(s);
    if (!cq) return failClosed('BAD_STICKERS'); // 先验所有贴纸；任何一张不合法则整轮都不发，避免文字已发后才发现
    cqImages.push({ id: s.id, cq });
  }
  // 发送前必须认领闸门签发的进程内一次性凭据：手写/序列化/复制对象、目标不符、重放或并发重放都在这里被拒，不调用任何发送函数。
  // 认领是同步的，发生在第一个 await 之前，避免并发投递同时通过。
  if (!claimApprovedConsumption(consumption, targetId)) return failClosed('NOT_APPROVED');
  // 1) 文字先发。失败/抛错：一张贴纸也不发。
  try {
    const okText = await transport.sendText(targetId, text);
    if (okText === false) return failClosed('TEXT_FAILED');
  } catch { return failClosed('TEXT_FAILED'); }
  // 2) 文字已发，再逐张发贴纸。失败的这张及后面的不发；保留已发记录。
  const stickersSent = [];
  for (const img of cqImages) {
    try {
      const okImg = await transport.sendImage(targetId, img.cq);
      if (okImg === false) return Object.freeze({ status: 'STICKER_FAILED', textSent: true, stickersSent: Object.freeze(stickersSent), failedStickerId: img.id });
      stickersSent.push(img.id);
    } catch {
      return Object.freeze({ status: 'STICKER_FAILED', textSent: true, stickersSent: Object.freeze(stickersSent), failedStickerId: img.id });
    }
  }
  return Object.freeze({ status: cqImages.length ? 'SENT_WITH_STICKERS' : 'SENT_TEXT', textSent: true, stickersSent: Object.freeze(stickersSent) });
}
