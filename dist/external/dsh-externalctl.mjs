// 对外控制面（常驻、独立于 external.enabled 的桥适配器）：动态名单唯一真相源 + 主号 QQ 指令执行 + 供内部会话使用的 CLI。
// 只读写配置指定的对外工作区（默认 ./data/external 下的 runtime/ 与 logs/），不接触主记忆/所有者私聊。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadExternalPolicy, DEFAULT_EXTERNAL_WORKSPACE } from './external-workspace.mjs';
import { createReasoningSettings, normalizeReasoningEffort, REASONING_EFFORTS, DEFAULT_REASONING_EFFORT } from './external-reasoning.mjs';
import { parseBudgetCommand, runBudgetCommand, runBudgetCli } from './external-budget-commands.mjs';

const MAX_ACTIVE_FRIENDS = 20;
const MAX_BLOCKED_FRIENDS = 5000;
const LOCK_WAIT_MS = 2_000;
const CANONICAL_EMPTY = '{"v":1,"active":[]}\n';
const LOG_LINE_RE = /^[A-Za-z0-9_:./-]{1,120}$/;
// 对外展示/状态输出用脱敏标识：绝不把完整 QQ 号/群号写进终端或聊天回执。
function maskIdentity(id) {
  const s = String(id);
  if (s.length <= 4) return '***';
  return s.slice(0, 2) + '****' + s.slice(-2);
}
// 紧急标记文件写失败时的同进程兜底：键为 `${root}|${owner}`；同进程其他 store/恢复助手仍能看到全局冻结。
const PROCESS_EMERGENCIES = new Set();

export const CONTROL_HELP_TEXT = [
  '【对外控制】主号私聊可用指令：',
  '对外 状态 — 看总开关、正在盯谁、在途数和最近变化',
  '对外 开始 <QQ号> — 开始盯着该好友（可多个，最多20个）',
  '对外 停止 <QQ号> — 只停该好友',
  '对外 停止 — 停止全部、不再自动回复',
  '对外 切换 <QQ号> — 只盯该好友，其他人全停',
  '对外 记录 <QQ号> [条数] — 看最近 1~10 条对外对话（只读）',
  '对外 拉黑列表 — 查看被永久断联的 QQ 号（只读）',
  '对外 解封 <QQ号> — 移出拉黑名单（不自动恢复聊天，仍需「对外 开始 <QQ号>」）',
  '对外 推理 [low|high|max|off] — 查看或调整对外聊天推理强度（默认 low，最低档）',
  '对外 额度 [QQ号] — 查看默认/今日覆盖/生效的限速与每日上限、硬停锁',
  '对外 用量 [QQ号] — 查看今天 token 与回复回合用量',
  '对外 限速 开|关 / 限速 [全局] 3分钟 8 / 限速 <QQ号> 关|2分钟 10|默认 — 今日限速',
  '对外 上限 全局 token <N>|回合 <N>|好友token <N>|默认 — 今日全局上限；不可不限',
  '对外 上限 <QQ号> token <N|不限>|回合 <N>|默认 — 今日该好友上限（回合不可不限）',
  '对外 额度 恢复默认 [QQ号] — 清空今日覆盖（不清用量）',
  '对外 恢复 — 解除全局硬停（不抹账；仍超限需先调高额度）',
  '默认：每真实QQ每5分钟5回合/日20回合、好友日3万token、全局日10万token；好友硬顶100万、全局硬顶500万；今日覆盖北京时间零点失效',
  '限速/回合/好友额度按每个真实发送者QQ分别计（群成员各算各的）；独立复核调用也计入预算；长期默认用 CLI budget set-default 修改',
  '推理强度在回合准入时固定，只影响之后的新回合；预算文件损坏/时钟回拨会 fail-closed 停新回合；锁残留可 CLI unlock 人工确认清理',
  '对外 帮助 — 显示本说明',
  '（停止/开始/切换/解封只改对外名单；不要关 external.enabled 总开关。被拉黑的 QQ 必须先解封才能再开始）',
].join('\n');

function frozen(o) { return Object.freeze(o); }
function sleepSync(ms) { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* noop */ } }
function isPositiveSafeInt(v) { return Number.isSafeInteger(v) && v > 0; }
export function parseQQArg(v) {
  if (typeof v !== 'string' || !/^\d{5,15}$/.test(v)) return null;
  const n = Number(v);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** 只识别主号私聊里的「对外 …」确定性指令；不匹配的普通聊天返回 null（交旧 QQ 路径/正常聊天）。 */
export function parseOwnerControl(raw) {
  if (typeof raw !== 'string' || raw.length > 120 || /\[CQ:/i.test(raw)) return null;
  let s = raw.trim();
  if (!s) return null;
  s = s.replace(/^\/+/, '').trim();
  const m = s.match(/^对外\s*(.*)$/s);
  if (!m) return null;
  const rest = m[1].trim();
  if (rest === '' || rest === '帮助' || rest.toLowerCase() === 'help') return frozen({ kind: 'help' });
  if (rest === '状态' || rest === '列表') return frozen({ kind: 'status' });
  if (rest === '停止' || rest === '停止全部' || rest === '全部停止') return frozen({ kind: 'stop_all' });
  if (rest === '拉黑列表' || rest === '拉黑名单' || rest === '黑名单') return frozen({ kind: 'blocked_list' });
  let x;
  if ((x = rest.match(/^开始\s*(\d+)$/))) { const peer = parseQQArg(x[1]); return peer ? frozen({ kind: 'start', peer }) : frozen({ kind: 'invalid' }); }
  if ((x = rest.match(/^停止\s*(\d+)$/))) { const peer = parseQQArg(x[1]); return peer ? frozen({ kind: 'stop', peer }) : frozen({ kind: 'invalid' }); }
  if ((x = rest.match(/^切换\s*(\d+)$/))) { const peer = parseQQArg(x[1]); return peer ? frozen({ kind: 'switch', peer }) : frozen({ kind: 'invalid' }); }
  if ((x = rest.match(/^解封\s*(\d+)$/))) { const peer = parseQQArg(x[1]); return peer ? frozen({ kind: 'unblock', peer }) : frozen({ kind: 'invalid' }); }
  if ((x = rest.match(/^记录\s*(\d+)(?:\s+(\d+))?$/))) {
    const peer = parseQQArg(x[1]);
    const count = x[2] === undefined ? 6 : Number(x[2]);
    if (!peer || !Number.isInteger(count) || count < 1 || count > 10) return frozen({ kind: 'invalid' });
    return frozen({ kind: 'records', peer, count });
  }
  if ((x = rest.match(/^推理(?:强度)?(?:\s+(\S+))?$/))) {
    if (!x[1]) return frozen({ kind: 'effort_query' });
    const level = normalizeReasoningEffort(x[1]);
    return level ? frozen({ kind: 'effort_set', level }) : frozen({ kind: 'effort_invalid' });
  }
  const bcmd = parseBudgetCommand(rest);
  if (bcmd) return bcmd;
  // 只把明显是控制动词后跟参数/空白的写法判为非法指令；像「对外停止了吗」这类自然句子交回旧路。
  if (/^(开始|停止|切换|记录|推理|解封)(?=$|\s|\d)/.test(rest)) return frozen({ kind: 'invalid' });
  return null;
}

/** 从 DSH profile 的 cordis.patch.yml 按缩进解析 dsh-qq-bridge 配置（只读简单 YAML 子集；注释/缺失/格式异常→null，调用方 fail-closed）。 */
export function parseProfileBridgeConfig(text) {
  if (typeof text !== 'string') return null;
  const lines = text.split(/\r?\n/);
  let start = -1;
  for (let i = 0; i < lines.length; i++) if (/^-\s+id:\s*dsh-qq-bridge\s*$/.test(lines[i])) { start = i; break; }
  if (start < 0) return null;
  const entries = new Map(); const stack = [];
  let inConfig = false; let configIndent = -1;
  for (let i = start + 1; i < lines.length; i++) {
    const raw = lines[i];
    if (/^\S/.test(raw)) break; // 下一个顶层项
    let line = raw.replace(/\s+#.*$/, '').trimEnd();
    const content = line.trim();
    if (!content || content.startsWith('#')) continue;
    const indent = line.match(/^\s*/)[0].length;
    if (!inConfig) { if (content === 'config:') { inConfig = true; configIndent = indent; } continue; }
    if (indent <= configIndent) break;
    const m = content.match(/^([A-Za-z0-9_.-]+):(?:\s*(.*))?$/);
    if (!m) continue; // 列表项等不影响路径栈
    const key = m[1]; let val = (m[2] ?? '').trim();
    while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
    const full = [...stack.map((s) => s.key), key].join('.');
    if (val !== '' && !/^[|>]/.test(val)) { val = val.replace(/^['"]|['"]$/g, ''); entries.set(full, val); }
    else stack.push({ indent, key });
  }
  const boolVal = (v) => (v === 'true' ? true : v === 'false' ? false : null);
  return {
    enabled: boolVal(entries.get('external.enabled')),
    adminQq: parseQQArg(entries.get('access.adminQq') || ''),
  // 机器人登录号必须来自 napcat.loginQq 本身；缺失/非法就留 0，绝不拿所有者账号代填（否则会让机器人账号混进可管理名单判断）。
  botLoginQq: parseQQArg(entries.get('napcat.loginQq') || ''),
    reasoningEffort: normalizeReasoningEffort(entries.get('external.reasoningEffort') || ''),
  };
}
function readProfilePath() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  // 显式给 DSH_HOME（测试/其它 profile）时优先用其下 profiles/desktop，避免继承的 DSH_PROFILE_DIR 指向真实 profile。
  const profile = process.env.DSH_HOME ? path.join(home, 'profiles', 'desktop') : (process.env.DSH_PROFILE_DIR || path.join(home, 'profiles', 'desktop'));
  return path.join(profile, 'cordis.patch.yml');
}

/**
 * 动态名单状态存储：锁内 读→校验→更新→原子写；refresh() 读盘（含签名/触碰/禁用标记/半写重试）。
 * disabled 的 store 构造与 refresh 都会在锁内强制写空名单 + runtime/external-disabled.marker；任何 enabled 的 store 读/写都会先看 marker。
 * @param {{root?:string, adminQq:number, botLoginQq?:number, enabled?:boolean, now?:()=>number, log?:(c:string,d?:string)=>void}} opts
 */
export function createExternalControlStore({ root = DEFAULT_EXTERNAL_WORKSPACE, adminQq, botLoginQq, enabled = false, now = () => Date.now(), log = null } = {}) {
  // 所有者账号与机器人登录号都必须显式给出且合法、互不相同；构造器默认不启用，缺配置不能静默启用。
  if (!isPositiveSafeInt(adminQq) || !isPositiveSafeInt(botLoginQq) || adminQq === botLoginQq) throw new Error('adminQq and botLoginQq must be positive distinct integers');
  const meta = loadExternalPolicy(root);
  const stateFile = path.join(meta.root, 'runtime', 'active-friends.json');
  const markerFile = path.join(meta.root, 'runtime', 'external-disabled.marker');
  const blockedFile = path.join(meta.root, 'runtime', 'blocked-friends.json');
  const blockedReadyFile = path.join(meta.root, 'runtime', 'blocked-friends.ready');
  const emergencyOwner = `${process.pid}-${randomBytes(6).toString('hex')}`;
  const blockingFailureFile = path.join(meta.root, 'runtime', `external-blocking-failure.${emergencyOwner}.marker`);
  const processEmergencyKey = `${meta.root}|${emergencyOwner}`;
  const lockFile = path.join(meta.root, 'runtime', 'active-friends.lock');
  const auditFile = path.join(meta.logsDir, 'control-audit.log');
  const eventsLog = path.join(meta.logsDir, 'events.log');
  const isEnabled = enabled === true;
  function isManageable(id) { return isPositiveSafeInt(id) && id !== adminQq && id !== botLoginQq; }
  function writeLog(code, detail = '') {
    try {
      if (typeof log === 'function') { log(code, detail); return; }
      const c = String(code).slice(0, 48); const d = String(detail || '').slice(0, 80);
      if (!LOG_LINE_RE.test(c) || (d !== '' && !LOG_LINE_RE.test(d))) return;
      fs.mkdirSync(meta.logsDir, { recursive: true });
      fs.appendFileSync(eventsLog, `${new Date(now()).toISOString()} ${c}${d ? ' ' + d : ''}\n`, { encoding: 'utf8', mode: 0o600 });
    } catch { /* 日志失败不影响主流程 */ }
  }
  const active = new Set();
  const epochs = new Map();
  const blocked = new Set(); // 已持久化的永久黑名单（数字 QQ 号）
  const quarantined = new Set(); // 本轮封禁持久化失败时只在进程内冻结的 QQ（仍拒绝往来；重启后需重新持久化）
  const fresh = new Set(); // 已解封但尚未重新开始聊天：首次重新聊天前必须清掉旧上下文
  const versions = new Map(); // 持久化的每 QQ 单调版本（blocked-friends.json.versions）：跨实例封禁周期标识
  const quarantineMeta = new Map(); // peer -> { originEpoch, epochAfter, owner }
  let lastRaw = null;
  let lastSig = '';
  let lastBlockedRaw = null;
  let lastBlockedSig = '';
  let lastQuarantineRetry = -Infinity;
  let localEmergency = false;
  let lastRefreshAt = now();
  let lastChange = 'init';
  let inFlight = 0;

  function audit(action, ok, changed, code = '') {
    try {
      fs.mkdirSync(meta.logsDir, { recursive: true });
      const rec = { ts: new Date(now()).toISOString(), action: String(action || 'unknown').slice(0, 32), ok: !!ok, changed: !!changed, activeCount: effectiveActive().length, blockedCount: effectiveBlocked().length, code: String(code || '').slice(0, 48) };
      fs.appendFileSync(auditFile, JSON.stringify(rec) + '\n', { encoding: 'utf8', mode: 0o600 });
    } catch { /* noop */ }
  }
  function bump(id) { epochs.set(id, (epochs.get(id) || 0) + 1); }
  function applyList(list, reason) {
    const next = new Set(list);
    let changed = false;
    for (const id of [...active]) if (!next.has(id)) { active.delete(id); bump(id); changed = true; }
    for (const id of next) if (!active.has(id)) { active.add(id); bump(id); changed = true; }
    if (changed) { lastChange = reason; lastRefreshAt = now(); }
    return changed;
  }
  function parseRaw(raw) {
    if (typeof raw !== 'string') return null;
    let obj; try { obj = JSON.parse(raw); } catch { return null; }
    if (!obj || obj.v !== 1 || !Array.isArray(obj.active) || obj.active.length > MAX_ACTIVE_FRIENDS) return null;
    if (!obj.active.every(isManageable) || new Set(obj.active).size !== obj.active.length) return null;
    return obj.active;
  }
  function statSig() { try { const st = fs.statSync(stateFile); return `${st.mtimeMs}:${st.size}`; } catch { return ''; } }
  function readState() {
    for (let i = 0; i < 3; i++) {
      try {
        const raw = fs.readFileSync(stateFile, 'utf8');
        const sig = statSig();
        const list = parseRaw(raw);
        if (list) return { status: 'ok', raw, list, sig };
        if (i < 2) { sleepSync(10); continue; }
        return { status: 'invalid', raw, sig };
      } catch (e) {
        if (e && e.code === 'ENOENT') return { status: 'missing', raw: null, sig: '' };
        if (i < 2) { sleepSync(10); continue; }
        return { status: 'invalid', raw: null, sig: '' };
      }
    }
    return { status: 'invalid', raw: null, sig: '' };
  }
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
  function writeStateRaw(list) {
    const data = JSON.stringify({ v: 1, active: [...list].sort((a, b) => a - b) }) + '\n';
    atomicWrite(stateFile, data);
    lastRaw = data; lastSig = statSig(); lastRefreshAt = now();
    return data;
  }
  function effectiveActive() { return [...active].filter((id) => !blocked.has(id) && !quarantined.has(id)).sort((a, b) => a - b); }
  function effectiveBlocked() { return [...new Set([...blocked, ...quarantined])].sort((a, b) => a - b); }
  function statSigOf(file) { try { const st = fs.statSync(file); return `${st.mtimeMs}:${st.size}`; } catch { return ''; } }
  function parseBlockedRaw(raw) {
    if (typeof raw !== 'string') return null;
    let obj; try { obj = JSON.parse(raw); } catch { return null; }
    if (!obj || obj.v !== 1 || !Array.isArray(obj.blocked) || obj.blocked.length > MAX_BLOCKED_FRIENDS) return null;
    if (!obj.blocked.every(isManageable) || new Set(obj.blocked).size !== obj.blocked.length) return null;
    const freshList = obj.fresh === undefined ? [] : obj.fresh;
    if (!Array.isArray(freshList) || freshList.length > MAX_BLOCKED_FRIENDS) return null;
    if (!freshList.every(isManageable) || new Set(freshList).size !== freshList.length) return null;
    const vobj = obj.versions === undefined ? {} : obj.versions;
    if (!vobj || typeof vobj !== 'object' || Array.isArray(vobj)) return null;
    const verEntries = Object.entries(vobj);
    if (verEntries.length > MAX_BLOCKED_FRIENDS) return null;
    const outVersions = {};
    for (const [k, val] of verEntries) {
      if (!/^[1-9]\d{0,15}$/.test(k)) return null;
      const id = Number(k);
      if (!isManageable(id) || !Number.isSafeInteger(val) || val <= 0) return null;
      outVersions[k] = val;
    }
    return { blocked: [...obj.blocked], fresh: [...freshList], versions: outVersions };
  }
  function readBlockedDisk() {
    for (let i = 0; i < 3; i++) {
      try {
        const raw = fs.readFileSync(blockedFile, 'utf8');
        const sig = statSigOf(blockedFile);
        const parsed = parseBlockedRaw(raw);
        if (parsed) return { status: 'ok', raw, sig, ...parsed };
        if (i < 2) { sleepSync(10); continue; }
        return { status: 'invalid' };
      } catch (e) {
        if (e && e.code === 'ENOENT') return { status: 'missing' };
        if (i < 2) { sleepSync(10); continue; }
        return { status: 'invalid' };
      }
    }
    return { status: 'invalid' };
  }
  /** 仅锁内调用：整份黑名单+待清名单+每 QQ 持久版本原子写，并更新缓存签名（跨文件不是事务，靠黑名单最终否决权保证安全）。 */
  function writeBlockedRaw(blockedList, freshList, versionsIn = versions) {
    const nextBlocked = [...new Set(blockedList)];
    const nextFresh = [...new Set(freshList)];
    if (nextBlocked.length > MAX_BLOCKED_FRIENDS || nextFresh.length > MAX_BLOCKED_FRIENDS
      || !nextBlocked.every(isManageable) || !nextFresh.every(isManageable)) {
      throw new Error('external blocklist capacity invalid');
    }
    const nextVersions = new Map();
    if (versionsIn instanceof Map) { for (const [id, v] of versionsIn) nextVersions.set(id, v); }
    else if (versionsIn && typeof versionsIn === 'object') { for (const [k, v] of Object.entries(versionsIn)) nextVersions.set(Number(k), Number(v)); }
    if (nextVersions.size > MAX_BLOCKED_FRIENDS) throw new Error('external blocklist capacity invalid');
    const versionsObj = {};
    for (const [id, val] of [...nextVersions.entries()].sort((a, b) => a[0] - b[0])) {
      if (!isManageable(id) || !Number.isSafeInteger(val) || val <= 0) throw new Error('external blocklist capacity invalid');
      versionsObj[String(id)] = val;
    }
    const data = JSON.stringify({
      v: 1,
      blocked: nextBlocked.sort((a, b) => a - b),
      fresh: nextFresh.sort((a, b) => a - b),
      versions: versionsObj,
    }) + '\n';
    atomicWrite(blockedFile, data);
    lastBlockedRaw = data; lastBlockedSig = statSigOf(blockedFile);
    versions.clear(); for (const [id, val] of nextVersions) versions.set(id, val);
    return data;
  }
  /** 首次初始化（无文件且无 ready 标记）写空黑名单；运行中/再次启动丢失文件一律 fail-closed。 */
  function initBlockedLocked() {
    let readyExists = false;
    try { fs.accessSync(blockedReadyFile); readyExists = true; }
    catch (e) { if (e && e.code === 'ENOENT') readyExists = false; else throw new Error('external blocklist invalid'); } // 权限/IO 错误不能当首次初始化
    const disk = readBlockedDisk();
    if (disk.status === 'ok') {
      blocked.clear(); fresh.clear(); versions.clear();
      for (const id of disk.blocked) blocked.add(id);
      for (const id of disk.fresh) fresh.add(id);
      for (const [k, v] of Object.entries(disk.versions || {})) versions.set(Number(k), v);
      lastBlockedRaw = disk.raw; lastBlockedSig = disk.sig;
      if (!readyExists) atomicWrite(blockedReadyFile, JSON.stringify({ v: 1, initialized: true }) + '\n');
      return;
    }
    if (disk.status === 'missing' && !readyExists) {
      writeBlockedRaw([], [], new Map());
      atomicWrite(blockedReadyFile, JSON.stringify({ v: 1, initialized: true }) + '\n');
      return;
    }
    throw new Error('external blocklist invalid');
  }
  /** 每次 refresh 锁内调用：读盘校验；缺失/损坏/读失败→抛错让整个对外管线暂停，保留最近可信的拒绝集合。 */
  function loadBlockedLocked() {
    const disk = readBlockedDisk();
    if (disk.status !== 'ok') { writeLog('external_blocklist_unavailable'); throw new Error('external_blocklist_unavailable'); }
    if (disk.raw === lastBlockedRaw && disk.sig === lastBlockedSig) return;
    const nextBlocked = new Set(disk.blocked); const nextFresh = new Set(disk.fresh);
    let changed = false;
    const allB = new Set([...blocked, ...nextBlocked]);
    for (const id of allB) if (blocked.has(id) !== nextBlocked.has(id)) { bump(id); changed = true; }
    // 持久版本跨实例单调：其他实例解封后再封禁同一 QQ 时成员关系可能恢复成原样，但版本已增加；
    // 加载时把本地 epoch 抬到持久版本（max），旧票据的 blockEpoch 立即失配作废。
    const nextVersions = new Map();
    for (const [k, v] of Object.entries(disk.versions || {})) nextVersions.set(Number(k), v);
    const allV = new Set([...versions.keys(), ...nextVersions.keys()]);
    for (const id of allV) {
      const nv = nextVersions.get(id) || 0;
      const was = versions.get(id) || 0;
      if (nv !== was) {
        if (nv > (epochs.get(id) || 0)) { epochs.set(id, nv); changed = true; }
        if (nv > 0) versions.set(id, nv); else versions.delete(id);
      }
    }
    blocked.clear(); for (const id of nextBlocked) blocked.add(id);
    fresh.clear(); for (const id of nextFresh) fresh.add(id);
    lastBlockedRaw = disk.raw; lastBlockedSig = disk.sig;
    if (changed) { lastChange = 'blocked_state_sync'; lastRefreshAt = now(); }
  }
  function markerFilesPresent() {
    try {
      const names = fs.readdirSync(path.dirname(blockingFailureFile));
      return names.some((n) => n.startsWith('external-blocking-failure.') && n.endsWith('.marker'));
    } catch (e) { return !(e && e.code === 'ENOENT'); } // 目录读失败按有故障处理（fail-closed）
  }
  function emergencyActive() {
    if (localEmergency) return true;
    for (const k of PROCESS_EMERGENCIES) if (k.startsWith(meta.root + '|')) return true;
    return markerFilesPresent();
  }
  /**
   * 每个 store/实例写自己的紧急 fail-closed 标记文件 external-blocking-failure.<owner>.marker；其他实例只要看到任意一个标记就整体暂停。
   * 一个实例恢复只能移除自己的标记，不能解除其他实例仍未处理的隔离；原子替换失败再试直接写，仍失败则登记同进程 PROCESS_EMERGENCIES 兜底。
   */
  /** 把本实例当前隔离集合（含原始授权版本与 active 原文快照）写入自己的紧急标记；进程若崩溃，重启时据此安全恢复或丢弃，而不是留下无法判断的全局暂停标记。 */
  function writeOwnMarkerLocked(reason) {
    const records = [...quarantined].map((peer) => {
      const qm = quarantineMeta.get(peer);
      return qm ? { peer, originEpoch: qm.originEpoch, epochAfter: qm.epochAfter, activeRaw: qm.activeRaw } : { peer, originEpoch: null, epochAfter: null, activeRaw: null };
    });
    const data = JSON.stringify({ v: 1, owner: emergencyOwner, pid: process.pid, reason: String(reason || 'block_failed').slice(0, 32), ts: now(), quarantined: records }) + '\n';
    try { atomicWrite(blockingFailureFile, data); localEmergency = false; PROCESS_EMERGENCIES.delete(processEmergencyKey); }
    catch {
      try { fs.mkdirSync(path.dirname(blockingFailureFile), { recursive: true }); fs.writeFileSync(blockingFailureFile, data, { encoding: 'utf8', mode: 0o600 }); localEmergency = false; PROCESS_EMERGENCIES.delete(processEmergencyKey); }
      catch { localEmergency = true; PROCESS_EMERGENCIES.add(processEmergencyKey); }
    }
  }
  function raiseEmergencyLocked(reason) { writeOwnMarkerLocked(reason); }
  /** 只清理本实例自己的标记；删除失败会抛错，让调用方保留隔离集合和紧急暂停、下个冷却周期重试。 */
  function clearOwnEmergencyMarker() {
    try { fs.unlinkSync(blockingFailureFile); } catch (e) { if (!(e && e.code === 'ENOENT')) throw e; }
    localEmergency = false; PROCESS_EMERGENCIES.delete(processEmergencyKey);
  }
  function ownMarkerNeedsCleanup() {
    if (localEmergency || PROCESS_EMERGENCIES.has(processEmergencyKey)) return true;
    try { fs.accessSync(blockingFailureFile); return true; }
    catch (e) { return !(e && e.code === 'ENOENT'); }
  }
  /**
   * 隔离集合适配恢复（冷却≥5s），必须在 loadBlockedLocked + active 磁盘同步之后调用：
   * ① 逐项核验原始封禁回合仍有效（active 仍含该 QQ 且本地 epoch 仍等于隔离时的 epochAfter；主人已停止/改名单则丢弃隔离、不永久封禁）；
   * ② 用锁内最新磁盘 blocked/fresh/versions 合并（不覆盖其他实例新写入），为待恢复 QQ 生成更高持久版本；
   * ③ 先持久化 blocked，再移除本实例自己的紧急标记（删标记失败则保留隔离下轮重试，不提前解除全局暂停），最后应用内存并清 active 残留。
   */
  function recoverQuarantineLocked() {
    if (!quarantined.size) {
      if (ownMarkerNeedsCleanup()) {
        const t0 = now();
        if (t0 - lastQuarantineRetry >= 5000) { lastQuarantineRetry = t0; try { clearOwnEmergencyMarker(); } catch { /* 下轮重试 */ } }
      }
      return;
    }
    const t = now();
    if (t - lastQuarantineRetry < 5000) return;
    lastQuarantineRetry = t;
    try {
      const valid = [];
      let droppedAny = false;
      for (const peer of [...quarantined]) {
        const qm = quarantineMeta.get(peer);
        // 必须能证明旧回合在隔离时确实持有当时有效的授权：originEpoch 为安全整数、只被隔离 bump 过一次（epochAfter=origin+1），
        // 且现在 active 仍包含该 QQ、未 blocked、当前 epoch 仍等于 epochAfter（隔离后主人停止/改名单/触碰都会使它失配而丢弃，绝不转永久封禁）。
        const stillValid = !!qm && Number.isSafeInteger(qm.originEpoch) && qm.epochAfter === qm.originEpoch + 1
          && active.has(peer) && !blocked.has(peer) && (epochs.get(peer) || 0) === qm.epochAfter;
        if (stillValid) valid.push(peer);
        else {
          quarantined.delete(peer); quarantineMeta.delete(peer);
          droppedAny = true;
          writeLog('external_quarantine_dropped', 'stale_origin');
        }
      }
      if (!valid.length) {
        clearOwnEmergencyMarker();
        return;
      }
      if (droppedAny) { try { writeOwnMarkerLocked('quarantine_updated'); } catch { /* 旧标记仍在，下次尝试 */ } }
      const merged = [...new Set([...blocked, ...valid])];
      const nextFresh = [...fresh].filter((id) => !valid.includes(id));
      const nextVersions = new Map(versions);
      const committedVersions = new Map();
      for (const peer of valid) {
        const nv = Math.max(nextVersions.get(peer) || 0, epochs.get(peer) || 0) + 1;
        nextVersions.set(peer, nv); committedVersions.set(peer, nv);
      }
      writeBlockedRaw(merged, nextFresh, nextVersions);
      // 写盘成功后再撤自己的紧急标记；删除失败会抛出并保留 quarantined + marker，冷却后重试。
      clearOwnEmergencyMarker();
      let activeDirty = false;
      for (const peer of valid) {
        blocked.add(peer); fresh.delete(peer); quarantined.delete(peer); quarantineMeta.delete(peer);
        epochs.set(peer, committedVersions.get(peer));
        if (active.has(peer)) { active.delete(peer); activeDirty = true; }
      }
      if (activeDirty) { try { writeStateRaw(active); } catch { writeLog('external_control_persist_failed'); } }
      lastChange = 'quarantine_persisted'; lastRefreshAt = now();
      writeLog('external_quarantine_flushed');
    } catch { /* 写盘或删标记失败：保留隔离与紧急标记，继续全局 fail-closed，下次冷却后再试 */ }
  }
  function isPidAlive(pid) {
    if (!Number.isSafeInteger(pid) || pid <= 0) return true;
    try { process.kill(pid, 0); return true; }
    catch (e) { return !(e && e.code === 'ESRCH'); } // 权限不足/未知错误按“仍存活”fail-closed；只有进程明确不存在才允许接管恢复
  }
  /**
   * 启动恢复（锁内、initBlockedLocked 之后）：仅接管“owner 进程已明确死亡”的孤立紧急标记。
   * 标记内持久化了每个被隔离 QQ 的原始授权：originEpoch、epochAfter=origin+1、隔离时 active 文件原文 activeRaw。
   * 仅当当前 active 文件原文与快照完全一致、仍含该 QQ、未被 blocked、且 origin 合法时才把它补写进正式黑名单（版本递增）；
   * 否则作为失效旧回合丢弃（只记固定代号）。同进程/仍存活实例的标记不动，保持全局 fail-closed（构造抛错），避免抢活实例的状态。
   * 标记损坏/旧格式/无法判断→保留标记并继续 fail-closed，等人工检查，绝不猜测后放行。
   */
  function recoverDeadOwnerMarkersLocked() {
    const dir = path.dirname(blockingFailureFile);
    let names = [];
    try { names = fs.readdirSync(dir).filter((n) => n.startsWith('external-blocking-failure.') && n.endsWith('.marker')); }
    catch { return; }
    for (const name of names) {
      const file = path.join(dir, name);
      if (file === blockingFailureFile) continue;
      let o = null;
      try { o = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
      if (!o || o.v !== 1 || typeof o.owner !== 'string' || !Number.isSafeInteger(o.pid) || !Array.isArray(o.quarantined)) continue; // 无法判断→保留
      if (o.pid === process.pid || isPidAlive(o.pid)) continue; // 活实例自己的标记由它自己恢复/解除
      let currentRaw = null;
      try { currentRaw = fs.readFileSync(stateFile, 'utf8'); } catch (e) { if (!(e && e.code === 'ENOENT')) currentRaw = null; }
      let activeList = null;
      if (typeof currentRaw === 'string') {
        try {
          const obj = JSON.parse(currentRaw);
          if (obj && obj.v === 1 && Array.isArray(obj.active) && obj.active.length <= MAX_ACTIVE_FRIENDS
            && obj.active.every(isManageable) && new Set(obj.active).size === obj.active.length) activeList = obj.active;
        } catch { activeList = null; }
      }
      const validPeers = [];
      for (const r of o.quarantined) {
        if (!r || !isPositiveSafeInt(r.peer) || !isManageable(r.peer)) continue;
        const epochOk = Number.isSafeInteger(r.originEpoch) && Number.isSafeInteger(r.epochAfter) && r.epochAfter === r.originEpoch + 1;
        const activeOk = Array.isArray(activeList) && activeList.includes(r.peer) && typeof r.activeRaw === 'string' && r.activeRaw === currentRaw;
        if (epochOk && activeOk && !blocked.has(r.peer)) validPeers.push(r.peer);
        else { try { writeLog('external_quarantine_dropped', 'startup_stale'); } catch { /* noop */ } }
      }
      const unique = [...new Set(validPeers)];
      try {
        if (unique.length) {
          const nextBlocked = [...new Set([...blocked, ...unique])];
          const nextFresh = [...fresh].filter((id) => !unique.includes(id));
          const nextVersions = new Map(versions);
          const assigned = new Map();
          for (const peer of unique) {
            const nv = Math.max(nextVersions.get(peer) || 0, epochs.get(peer) || 0, 1) + 1;
            nextVersions.set(peer, nv); assigned.set(peer, nv);
          }
          writeBlockedRaw(nextBlocked, nextFresh, nextVersions);
          for (const peer of unique) { blocked.add(peer); fresh.delete(peer); quarantined.delete(peer); quarantineMeta.delete(peer); epochs.set(peer, assigned.get(peer)); }
          writeLog('external_quarantine_recovered_startup', 'recovered');
        } else {
          writeLog('external_quarantine_recovered_startup', 'dropped');
        }
        fs.unlinkSync(file);
      } catch { /* 写盘/删标记失败：保留该标记，下面 emergencyActive 仍会抛错 fail-closed */ }
    }
  }
  /**
   * 线性化「最终版本校验 + 发起发送」：持有共享文件锁期间先同步最新磁盘状态（blocked/fresh/versions/active/隔离恢复/紧急标记），
   * 再同步执行 callback（callback 内完成 isBlocked/epoch 校验并**立即调用** client.sendPrivate/sendGroup，不等网络 Promise，返回该 Promise 给调用方在锁外等待）。
   * 其他进程的解封/再封禁/停止必须拿同一把锁，因此无法在本次校验与发送调用之间插入；锁只持有到 callback 返回即释放，不等待网络。
   */
  function withFreshStateLocked(callback) {
    if (typeof callback !== 'function') return frozen({ ok: false, error: 'callback_invalid' });
    if (!isEnabled) return frozen({ ok: false, error: 'disabled' });
    const token = acquireLock();
    if (!token) { writeLog('external_control_lock_failed'); return frozen({ ok: false, error: 'lock_failed' }); }
    try {
      try {
        loadBlockedLocked();
        const activeResult = syncActiveFromDiskUnlocked();
        recoverQuarantineLocked();
        if (emergencyActive()) return frozen({ ok: false, error: 'state_error' });
        if (activeResult === 'disabled' || !isEnabled) return frozen({ ok: false, error: 'disabled' });
      } catch { return frozen({ ok: false, error: 'state_error' }); }
      try { return callback(); } catch { return frozen({ ok: false, error: 'callback_error' }); }
    } finally { releaseLock(token); }
  }
  function readMarker() {
    try { const raw = fs.readFileSync(markerFile, 'utf8'); const o = JSON.parse(raw); return !!(o && o.v === 1 && o.disabled === true); }
    catch (e) { return e && e.code === 'ENOENT' ? false : true; } // 标记损坏/不可读时按 disabled 处理（fail-closed）
  }
  function writeMarkerLocked() { atomicWrite(markerFile, JSON.stringify({ v: 1, disabled: true, nonce: randomBytes(8).toString('hex'), ts: Date.now() }) + '\n'); }
  /**
   * 互斥锁：带随机 owner token 的锁文件，wx 原子创建。规则极简以防 TOCTOU：
   * 只在锁文件不存在时原子创建；发现已存在就有限等待，绝不自动删除/接管任何他人或陈旧锁。
   * 因此两次“先校验再删除”永不发生；releaseLock 只由持有自己 token 的进程执行，且持锁期间别人无法创建同名文件。
   * 进程崩溃留下的锁只能由操作者确认无桥占用后用 CLI `unlock` 或手动删除；所有分支（含满锁重试）都受同一 2s deadline 约束。
   */
  function acquireLock() {
    fs.mkdirSync(path.dirname(lockFile), { recursive: true });
    const token = randomBytes(12).toString('hex');
    const start = Date.now();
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
  /** 只在锁文件当前 owner token 是自己时释放；由于没有任何自动回收/抢占，持锁期间文件不可能被他人合法替换。 */
  function releaseLock(token) {
    try {
      const raw = fs.readFileSync(lockFile, 'utf8'); let info = null; try { info = JSON.parse(raw); } catch { info = null; }
      if (info && info.token === token) fs.unlinkSync(lockFile);
    } catch { /* noop */ }
  }

  /** 锁内按磁盘权威同步 active：先看 disabled marker，再按 raw+sig 应用名单；删除/新增/触碰都递增 epoch。 */
  function syncActiveFromDiskUnlocked() {
    if (readMarker()) {
      lastRaw = null; lastSig = '';
      if (active.size > 0) { applyList([], 'disabled_by_other_process'); writeLog('external_control_disabled_by_other'); }
      else if (!isEnabled) lastChange = 'disabled';
      return 'disabled';
    }
    const res = readState();
    if (res.status === 'ok') {
      // 只清理已持久拉黑（blocked）的残留；quarantined 保留在 active 内存里供恢复时核验原始授权版本，对外仍由 effectiveActive/isActive 过滤。
      const sanitizedList = res.list.filter((id) => !blocked.has(id));
      const scrubbed = sanitizedList.length !== res.list.length;
      let rawNow = res.raw; let sigNow = res.sig;
      if (scrubbed) {
        // 黑名单最终否决权：磁盘 active 里残留被拉黑 QQ（上次清理写失败/人工写回）时在锁内顺手清掉；持久化失败也不影响内存拒绝。
        try { rawNow = writeStateRaw(sanitizedList); sigNow = statSig(); } catch { writeLog('external_control_persist_failed'); rawNow = res.raw; sigNow = res.sig; }
      }
      if (rawNow === lastRaw && sigNow === lastSig && !scrubbed) return 'ok';
      const beforeList = [...active];
      const sameRaw = rawNow === lastRaw;
      lastRaw = rawNow; lastSig = sigNow;
      if (sameRaw && !scrubbed) {
        if (active.size > 0) { for (const id of active) bump(id); lastChange = 'state_touched'; lastRefreshAt = now(); writeLog('external_control_state_touched'); }
        return 'ok';
      }
      applyList(sanitizedList, sanitizedList.length ? 'state_sync' : 'state_emptied_by_file');
      if (active.size > 0 && active.size === beforeList.length && beforeList.every((id) => active.has(id))) {
        for (const id of active) bump(id);
        lastChange = 'state_touched'; lastRefreshAt = now();
        writeLog('external_control_state_touched');
      }
      return 'ok';
    }
    if (res.status === 'missing') {
      if (lastRaw === null && lastSig === '' && active.size === 0) return 'missing';
      lastRaw = null; lastSig = '';
      writeLog('external_control_state_missing');
      applyList([], 'state_missing');
      return 'missing';
    }
    // invalid：半写重试 3 次仍失败 → fail-closed 为空名单；同一份坏内容+签名只记一次日志
    if (res.raw === lastRaw && res.sig === lastSig) return 'invalid';
    lastRaw = res.raw; lastSig = res.sig || '';
    writeLog('external_control_state_invalid');
    applyList([], 'state_invalid');
    return 'invalid';
  }
  /**
   * 锁内统一顺序（GPT 第二轮修复）：
   * ① 先 loadBlockedLocked 读并校验锁内最新黑名单/fresh/持久版本（恢复不得拿实例旧缓存覆盖别人刚写入的封禁）；
   * ② 再同步 active 最新状态（含 blocked/quarantined 残留清理与 epoch）；
   * ③ 最后按最新 active/epoch 核验隔离回合是否仍有效并尝试恢复（或丢弃失效回合）；
   * ④ 只要还有任意实例的紧急标记/未解除隔离，就整体抛错暂停对外管线（constructor/refresh 捕获后 fail-closed）。
   */
  function syncFromDiskUnlocked() {
    loadBlockedLocked();
    const result = syncActiveFromDiskUnlocked();
    recoverQuarantineLocked();
    if (emergencyActive()) { writeLog('external_blocking_failure_active'); throw new Error('external_blocklist_unavailable'); }
    return result;
  }
  function refresh() {
    if (!isEnabled) {
      if (active.size > 0) applyList([], 'disabled');
      const token = acquireLock();
      if (!token) { // 拿不到锁：内存已清空；无法写盘时也不能让旧授权继续存在
        writeLog('external_control_lock_failed');
        throw new Error('control_lock_unavailable');
      }
      try {
        loadBlockedLocked();
        recoverQuarantineLocked();
        if (emergencyActive()) { writeLog('external_blocking_failure_active'); throw new Error('external_blocklist_unavailable'); }
        if (!readMarker()) writeMarkerLocked();
        let canonical = false;
        try { const raw = fs.readFileSync(stateFile, 'utf8'); if (raw === CANONICAL_EMPTY) { canonical = true; lastRaw = raw; lastSig = statSig(); } } catch (e) { if (!(e && e.code === 'ENOENT')) throw e; }
        if (!canonical) writeStateRaw([]);
        lastChange = 'disabled';
      } catch (e) { if (e && e.message === 'external_blocklist_unavailable') throw e; writeLog('external_control_persist_failed'); throw new Error('control_persist_failed'); }
      finally { releaseLock(token); }
      return;
    }
    const token = acquireLock();
    if (!token) { writeLog('external_control_lock_failed'); throw new Error('control_lock_unavailable'); }
    try { syncFromDiskUnlocked(); } finally { releaseLock(token); }
  }
  /** 锁内 updater：基于最新磁盘名单计算 next（null=无变化；{error} 拒绝）；同步/应用/原子写失败完整回滚所有元数据。 */
  function update(updater, reason = 'command') {
    if (typeof updater !== 'function') return frozen({ ok: false, reason: 'invalid_updater' });
    const token = acquireLock();
    if (!token) { writeLog('external_control_lock_failed'); return frozen({ ok: false, reason: 'lock_failed' }); }
    try {
      const state = syncFromDiskUnlocked();
      const disabledNow = state === 'disabled' || !isEnabled;
      let proposal;
      try { proposal = updater(Object.freeze(effectiveActive())); } catch { return frozen({ ok: false, reason: 'updater_error' }); }
      if (proposal && typeof proposal === 'object' && !Array.isArray(proposal) && typeof proposal.error === 'string') return frozen({ ok: false, reason: proposal.error });
      if (proposal === null || proposal === undefined) return frozen({ ok: true, changed: false, active: Object.freeze(effectiveActive()) });
      if (!proposal || !Array.isArray(proposal.next)) return frozen({ ok: false, reason: 'invalid' });
      const next = [...new Set(proposal.next)];
      if (next.length > MAX_ACTIVE_FRIENDS || !next.every(isManageable)) return frozen({ ok: false, reason: 'invalid' });
      if (next.some((id) => blocked.has(id) || quarantined.has(id))) return frozen({ ok: false, reason: 'blocked', active: Object.freeze(effectiveActive()) });
      if (disabledNow && next.length > 0) return frozen({ ok: false, reason: 'disabled', active: Object.freeze(effectiveActive()) });
      const snap = { active: [...active], epochs: new Map(epochs), lastChange, lastRefreshAt, lastRaw, lastSig };
      const changed = applyList(next, reason);
      if (!changed && proposal.forceWrite !== true) return frozen({ ok: true, changed: false, active: Object.freeze(effectiveActive()) });
      if (changed) lastChange = reason;
      try { writeStateRaw(active); }
      catch {
        active.clear(); for (const id of snap.active) active.add(id);
        epochs.clear(); for (const [k, v] of snap.epochs) epochs.set(k, v);
        lastChange = snap.lastChange; lastRefreshAt = snap.lastRefreshAt; lastRaw = snap.lastRaw; lastSig = snap.lastSig;
        writeLog('external_control_persist_failed');
        return frozen({ ok: false, reason: 'persist_failed', active: Object.freeze(effectiveActive()) });
      }
      return frozen({ ok: true, changed, active: Object.freeze(effectiveActive()) });
    } finally { releaseLock(token); }
  }
  function commit(nextList, reason = 'command') { return update(() => (Array.isArray(nextList) ? { next: nextList } : { error: 'invalid' }), reason); }
  /**
   * 永久拉黑：锁内先持久化 blocked-friends.json（加入该 QQ、清 fresh），再把该 QQ 从 active 持久移除。
   * 黑名单优先级高于 active；若第二步写失败，黑名单已生效且内存/读侧仍由黑名单否决（activeCleanupPending=true）。
   * 第一步持久化失败：该 QQ 立即进入进程内隔离集合（isBlocked=true、epoch 递增），但返回 ok:false 且绝不发「已永久拉黑」成功通知。
   */
  /** 把该 QQ 记入本实例隔离集合并记录原始授权（仅递增一次 epoch；valid 恢复时要求 active/epoch 仍与隔离时一致）。 */
  function addQuarantine(peer, expectedEpoch) {
    if (quarantined.has(peer)) return;
    quarantined.add(peer); bump(peer);
    quarantineMeta.set(peer, {
      originEpoch: Number.isSafeInteger(expectedEpoch) ? expectedEpoch : null,
      epochAfter: epochs.get(peer) || 0, owner: emergencyOwner,
      activeRaw: typeof lastRaw === 'string' ? lastRaw : null,
    });
  }
  function blockPeer(peer, opts = {}) {
    if (!isManageable(peer)) return frozen({ ok: false, reason: 'invalid' });
    const expectedEpoch = opts && Number.isSafeInteger(opts.expectedEpoch) ? opts.expectedEpoch : null;
    // 本地已知的旧回合版本立即判 stale：不让一个早已失效的 expectedEpoch 通过“先隔离、后恢复”变成永久封禁。
    if (expectedEpoch !== null && (!active.has(peer) || blocked.has(peer) || quarantined.has(peer) || (epochs.get(peer) || 0) !== expectedEpoch)) {
      writeLog('external_block_skipped', 'stale_origin');
      return frozen({ ok: false, reason: 'stale_origin', active: Object.freeze(effectiveActive()), blocked: Object.freeze(effectiveBlocked()) });
    }
    const token = acquireLock();
    if (!token) {
      writeLog('external_control_lock_failed');
      if (expectedEpoch === null) return frozen({ ok: false, reason: 'lock_failed', quarantined: false });
      addQuarantine(peer, expectedEpoch); lastChange = 'block_persist_failed'; lastRefreshAt = now();
      raiseEmergencyLocked('lock_failed');
      return frozen({ ok: false, reason: 'lock_failed', quarantined: true, active: Object.freeze(effectiveActive()), blocked: Object.freeze(effectiveBlocked()) });
    }
    try {
      try { syncFromDiskUnlocked(); }
      catch {
        if (expectedEpoch === null || !active.has(peer) || blocked.has(peer) || quarantined.has(peer) || (epochs.get(peer) || 0) !== expectedEpoch) {
          writeLog('external_block_skipped', 'stale_origin');
          return frozen({ ok: false, reason: 'stale_origin', active: Object.freeze(effectiveActive()), blocked: Object.freeze(effectiveBlocked()) });
        }
        addQuarantine(peer, expectedEpoch); lastChange = 'block_persist_failed'; lastRefreshAt = now();
        raiseEmergencyLocked('state_error');
        return frozen({ ok: false, reason: 'state_error', quarantined: true, active: Object.freeze(effectiveActive()), blocked: Object.freeze(effectiveBlocked()) });
      }
      if (blocked.has(peer)) return frozen({ ok: true, changed: false, alreadyBlocked: true, blockEpoch: Math.max(epochs.get(peer) || 0, versions.get(peer) || 0), active: Object.freeze(effectiveActive()), blocked: Object.freeze(effectiveBlocked()) });
      // 发起回合时的授权版本必须仍然有效：若主人已停止该好友/停止全部/外部触碰导致 epoch 变化，旧回合不得再把对方永久拉黑或回击。
      if (expectedEpoch !== null && (!active.has(peer) || blocked.has(peer) || quarantined.has(peer) || (epochs.get(peer) || 0) !== expectedEpoch)) {
        writeLog('external_block_skipped', 'stale_origin');
        return frozen({ ok: false, reason: 'stale_origin', active: Object.freeze(effectiveActive()), blocked: Object.freeze(effectiveBlocked()) });
      }
      const nextBlocked = [...blocked, peer];
      const nextFresh = [...fresh].filter((id) => id !== peer);
      // 持久版本 = max(已存版本, 本地 epoch)+1：锁内生成，跨实例“解封→重新开始→再封禁”后版本必然变化，旧票据 blockEpoch 失配。
      const nextVersions = new Map(versions);
      const blockVersion = Math.max(nextVersions.get(peer) || 0, epochs.get(peer) || 0) + 1;
      nextVersions.set(peer, blockVersion);
      try { writeBlockedRaw(nextBlocked, nextFresh, nextVersions); }
      catch {
        addQuarantine(peer, expectedEpoch); lastChange = 'block_persist_failed'; lastRefreshAt = now();
        raiseEmergencyLocked('persist_failed');
        writeLog('external_control_persist_failed');
        // active 保持不动（对外仍由 quarantined 过滤），恢复时才能用 active+epoch 严格核验原回合仍有效；
        // 若进程崩溃，紧急标记文件里持久化了隔离对象与授权快照，重启时由恢复流程核验后再落盘或丢弃。
        return frozen({ ok: false, reason: 'persist_failed', quarantined: true, active: Object.freeze(effectiveActive()), blocked: Object.freeze(effectiveBlocked()) });
      }
      blocked.add(peer); quarantined.delete(peer); quarantineMeta.delete(peer); fresh.delete(peer);
      epochs.set(peer, blockVersion);
      lastChange = 'blocked'; lastRefreshAt = now();
      let activeCleanupPending = false;
      if (active.has(peer)) {
        active.delete(peer);
        try { writeStateRaw(active); } catch { activeCleanupPending = true; writeLog('external_control_persist_failed'); }
      }
      writeLog('external_block_committed');
      return frozen({ ok: true, changed: true, blockEpoch: blockVersion, active: Object.freeze(effectiveActive()), blocked: Object.freeze(effectiveBlocked()), activeCleanupPending });
    } catch { writeLog('external_block_state_error'); return frozen({ ok: false, reason: 'state_error' }); }
    finally { releaseLock(token); }
  }
  /**
   * 解封：顺序严格为 ①确保已从 active 持久移除（失败则还原并中止，绝不先撤黑名单）②持久化从 blocked 移除并加入 fresh
   * ③内存更新、递增 epoch 使旧票据/旧任务失效。解封本身不恢复聊天；fresh 标记保证重新开始后首次聊天前清掉旧上下文。
   */
  function unblockPeer(peer) {
    if (!isManageable(peer)) return frozen({ ok: false, reason: 'invalid' });
    const token = acquireLock();
    if (!token) { writeLog('external_control_lock_failed'); return frozen({ ok: false, reason: 'lock_failed' }); }
    try {
      try { syncFromDiskUnlocked(); } catch { return frozen({ ok: false, reason: 'state_error' }); }
      if (!blocked.has(peer) && !quarantined.has(peer)) return frozen({ ok: true, changed: false, active: Object.freeze(effectiveActive()), blocked: Object.freeze(effectiveBlocked()) });
      const diskState = readState();
      const diskHasPeer = diskState.status === 'ok' && diskState.list.includes(peer);
      if (active.has(peer) || diskHasPeer) {
        const snap = { active: new Set(active), epochs: new Map(epochs), lastChange, lastRefreshAt, lastRaw, lastSig };
        const nextActive = diskState.status === 'ok'
          ? diskState.list.filter((id) => id !== peer && !blocked.has(id) && !quarantined.has(id))
          : effectiveActive().filter((id) => id !== peer);
        try { applyList(nextActive, 'unblock_active_cleanup'); writeStateRaw(active); }
        catch {
          active.clear(); for (const id of snap.active) active.add(id);
          epochs.clear(); for (const [k, v] of snap.epochs) epochs.set(k, v);
          lastChange = snap.lastChange; lastRefreshAt = snap.lastRefreshAt; lastRaw = snap.lastRaw; lastSig = snap.lastSig;
          writeLog('external_control_persist_failed');
          return frozen({ ok: false, reason: 'persist_failed', active: Object.freeze(effectiveActive()), blocked: Object.freeze(effectiveBlocked()) });
        }
      }
      const nextBlocked = [...blocked].filter((id) => id !== peer);
      const nextFresh = [...new Set([...fresh, peer])];
      const nextVersions = new Map(versions);
      const newVersion = Math.max(nextVersions.get(peer) || 0, epochs.get(peer) || 0) + 1;
      nextVersions.set(peer, newVersion);
      try { writeBlockedRaw(nextBlocked, nextFresh, nextVersions); }
      catch { writeLog('external_control_persist_failed'); return frozen({ ok: false, reason: 'persist_failed', active: Object.freeze(effectiveActive()), blocked: Object.freeze(effectiveBlocked()) }); }
      blocked.delete(peer); quarantined.delete(peer); quarantineMeta.delete(peer); fresh.add(peer);
      epochs.set(peer, newVersion);
      lastChange = 'unblocked'; lastRefreshAt = now();
      writeLog('external_control_unblock');
      return frozen({ ok: true, changed: true, active: Object.freeze(effectiveActive()), blocked: Object.freeze(effectiveBlocked()) });
    } catch { writeLog('external_block_state_error'); return frozen({ ok: false, reason: 'state_error' }); }
    finally { releaseLock(token); }
  }
  /** fresh 标记：桥在重新开始聊天后的首个入站前清掉旧线程，清完才持久移除该标记（失败则本条丢弃、下次重试）。 */
  function clearFresh(peer) {
    if (!isManageable(peer)) return frozen({ ok: false, reason: 'invalid' });
    if (!fresh.has(peer)) return frozen({ ok: true, changed: false });
    const token = acquireLock();
    if (!token) { writeLog('external_control_lock_failed'); return frozen({ ok: false, reason: 'lock_failed' }); }
    try {
      try { syncFromDiskUnlocked(); } catch { return frozen({ ok: false, reason: 'state_error' }); }
      if (!fresh.has(peer)) return frozen({ ok: true, changed: false });
      const nextFresh = [...fresh].filter((id) => id !== peer);
      try { writeBlockedRaw([...blocked], nextFresh, versions); }
      catch { writeLog('external_control_persist_failed'); return frozen({ ok: false, reason: 'persist_failed' }); }
      fresh.delete(peer); lastChange = 'fresh_cleared'; lastRefreshAt = now();
      return frozen({ ok: true, changed: true });
    } finally { releaseLock(token); }
  }
  function beginRequest() { inFlight += 1; }
  function endRequest() { if (inFlight > 0) inFlight -= 1; }

  {
    const token = acquireLock();
    if (!token) throw new Error('external control lock unavailable');
    try {
      // 新配置明确 enabled=true：在锁内撤掉旧的 disabled 标记；此后磁盘名单（disabled 期间已被清空）是唯一依据，必须显式开始。
      if (isEnabled) { try { fs.unlinkSync(markerFile); } catch (e) { if (!(e && e.code === 'ENOENT')) throw e; } }
      // 黑名单首次初始化（无文件且无 ready 标记）写空文件；已有 ready 却丢失/损坏文件会抛错→fail-closed。
      initBlockedLocked();
      recoverDeadOwnerMarkersLocked();
      if (emergencyActive()) throw new Error('external blocklist emergency');
    } finally { releaseLock(token); }
  }
  refresh(); // 失败直接抛出→调用方 fail-closed（plugin 捕获后不启用对外适配器/控制面）
  return frozen({
    root: meta.root, stateFile, blockedFile, lockFile,
    isEnabled: () => isEnabled, refresh, update, commit, withFreshStateLocked,
    blockPeer, unblockPeer, clearFresh,
    isBlocked: (id) => blocked.has(id) || quarantined.has(id),
    isFresh: (id) => fresh.has(id) && !blocked.has(id) && !quarantined.has(id),
    getBlocked: () => Object.freeze(effectiveBlocked()),
    isActive: (id) => active.has(id) && !blocked.has(id) && !quarantined.has(id), epoch: (id) => epochs.get(id) ?? 0,
    getActive: () => Object.freeze(effectiveActive()),
    isManageable: (id) => isManageable(id),
    getInFlight: () => inFlight, getLastRefreshAt: () => lastRefreshAt, getLastChange: () => lastChange,
    beginRequest, endRequest, audit, log: writeLog,
  });
}

/** 执行一条已解析的主号控制指令；所有回执只经 replyOwner 发给主号。 */
export async function runControlCommand({ store, cmd, replyOwner, getHistory = () => [], getStats = () => ({}), reasoning = null, budget = null } = {}) {
  const enabled = store.isEnabled();
  const reasoningSettings = reasoning || createReasoningSettings({ root: store.root });
  const audit = (ok, changed, code = '') => store.audit(cmd && cmd.kind, ok, changed, code);
  try {
    store.refresh();
    if (typeof cmd.kind === 'string' && cmd.kind.startsWith('budget_')) {
      return await runBudgetCommand({ root: store.root, budget, cmd, replyOwner, isManageable: (id) => store.isManageable(id), audit: (ok, changed, code) => store.audit(cmd.kind, ok, changed, code), log: (c) => store.log(c) });
    }
    if (cmd.kind === 'help') {
      store.log('external_control_help');
      await replyOwner(CONTROL_HELP_TEXT);
      audit(true, false); return frozen({ status: 'OWNER_CONTROL', action: 'help', ok: true });
    }
    if (cmd.kind === 'invalid') {
      store.log('external_control_invalid');
      await replyOwner('指令没看懂～发「对外 帮助」看可用写法。');
      audit(false, false, 'invalid'); return frozen({ status: 'OWNER_CONTROL', action: 'invalid', ok: false });
    }
    if (cmd.kind === 'status') {
      store.log('external_control_status');
      const list = store.getActive(); const s = getStats() || {};
      const blockedList = typeof store.getBlocked === 'function' ? store.getBlocked() : [];
      const head = list.length ? `正在盯着：${list.map(maskIdentity).join('、')}` : '正在盯着：无（不会自动回复任何外部好友）';
      const lines = [
        '【对外状态】',
        `总开关：${enabled ? '开' : '关（对外停用，名单强制为空；恢复后需重新「对外 开始 <QQ号>」）'}`,
        head,
        `拉黑名单：${blockedList.length ? blockedList.length + ' 人（发「对外 拉黑列表」查看）' : '无'}`,
        `在途回复：${store.getInFlight()} 条｜本次运行已处理 ${s.handled ?? 0} 条，拦截 ${s.stopped ?? 0} 条`,
        `对外推理强度：${reasoningSettings.get()}（默认 ${DEFAULT_REASONING_EFFORT}；可选 ${REASONING_EFFORTS.join('/')}）`,
        `名单最近刷新：${new Date(store.getLastRefreshAt()).toLocaleTimeString('zh-CN', { hour12: false })}｜最近变化：${store.getLastChange()}`,
        '发「对外 帮助」看指令。',
      ];
      await replyOwner(lines.join('\n'));
      audit(true, false); return frozen({ status: 'OWNER_CONTROL', action: 'status', ok: true });
    }
    if (cmd.kind === 'records') {
      const peer = cmd.peer;
      if (!store.isManageable(peer)) { await replyOwner('这个号码不能作为对外好友哦。'); audit(false, false, 'bad_peer'); return frozen({ status: 'OWNER_CONTROL', action: 'records', ok: false }); }
      let history = [];
      try { const h = getHistory(peer, cmd.count); if (Array.isArray(h)) history = h; } catch { history = []; }
      store.log('external_control_records');
      if (history.length === 0) await replyOwner(`【对外记录 ${peer}】\n暂无对话记录。`);
      else {
        const lines = history.slice(-cmd.count).map((m) => {
          // 记录回执是纯文本：把可能被 OneBot 当 CQ 码/HTML 实体解析的 ASCII 符号换成全角，避免历史文本注入标记。
          let t = String(m && m.text != null ? m.text : '').replace(/\s+/g, ' ').replace(/&/g, '＆').replace(/\[/g, '［').replace(/\]/g, '］');
          if (t.length > 180) t = t.slice(0, 180) + '…';
        return `${m && m.role === 'assistant' ? '本角色' : '对方'}：${t}`;
        });
        await replyOwner([`【对外记录 ${peer} · 最近${lines.length}条】`, ...lines, '（只读查询，不会发给对方）'].join('\n'));
      }
      audit(true, false); return frozen({ status: 'OWNER_CONTROL', action: 'records', ok: true });
    }
    if (cmd.kind === 'blocked_list') {
      const list = typeof store.getBlocked === 'function' ? store.getBlocked() : [];
      store.log('external_control_blocked_list');
      const text = list.length
        ? [`【对外拉黑名单】共 ${list.length} 人：${list.map(maskIdentity).join('、')}`, '发「对外 解封 <QQ号>」可移出；解封不会自动恢复聊天，仍需发「对外 开始 <QQ号>」，并从干净的新上下文开始。'].join('\n')
        : '【对外拉黑名单】暂无被拉黑的好友。';
      await replyOwner(text);
      audit(true, false); return frozen({ status: 'OWNER_CONTROL', action: 'blocked_list', ok: true, blockedCount: list.length, blockedMasked: Object.freeze(list.map(maskIdentity)) });
    }
    if (cmd.kind === 'unblock') {
      const peer = cmd.peer;
      if (!store.isManageable(peer)) { await replyOwner('这个号码不能作为对外好友哦。'); audit(false, false, 'bad_peer'); return frozen({ status: 'OWNER_CONTROL', action: 'unblock', ok: false }); }
      const res = store.unblockPeer(peer);
      if (!res.ok) { await replyOwner('保存状态失败，这次没有解封成功。'); audit(false, false, res.reason); return frozen({ status: 'OWNER_CONTROL', action: 'unblock', ok: false, reason: res.reason }); }
      if (!res.changed) { await replyOwner(`${peer} 现在不在拉黑名单里。`); audit(true, false); return frozen({ status: 'OWNER_CONTROL', action: 'unblock', ok: true, changed: false }); }
      await replyOwner(`已把 ${peer} 移出拉黑名单。不会自动恢复聊天；要重新开始请发「对外 开始 ${peer}」，会从干净的新上下文开始。`);
      audit(true, true); return frozen({ status: 'OWNER_CONTROL', action: 'unblock', ok: true, changed: true });
    }
    if (cmd.kind === 'effort_query' || cmd.kind === 'effort_set' || cmd.kind === 'effort_invalid') {
      const cur = reasoningSettings.get();
      if (cmd.kind === 'effort_query') {
        await replyOwner(`对外聊天推理强度：${cur}（默认 ${DEFAULT_REASONING_EFFORT}；可选 low / high / max / off）`);
        audit(true, false); return frozen({ status: 'OWNER_CONTROL', action: 'effort_query', ok: true, effort: cur });
      }
      if (cmd.kind === 'effort_invalid') {
        await replyOwner('档位不对～可用：low（默认最低档）/ high / max / off（关闭思考）。例：对外 推理 high');
        audit(false, false, 'invalid_effort'); return frozen({ status: 'OWNER_CONTROL', action: 'effort_set', ok: false, reason: 'invalid_effort' });
      }
      const res = reasoningSettings.set(cmd.level);
      if (!res.ok) {
        await replyOwner(res.reason === 'lock_failed' ? '设置被占用，这次没改成，稍后再试一次。' : '保存推理强度失败，这次没有生效。');
        audit(false, false, res.reason); return frozen({ status: 'OWNER_CONTROL', action: 'effort_set', ok: false, reason: res.reason });
      }
      store.log('external_control_effort');
      await replyOwner(res.changed ? `好，对外聊天推理强度已调为 ${res.value}（只影响之后的新回合）。` : `对外聊天推理强度已经是 ${res.value} 了。`);
      audit(true, res.changed); return frozen({ status: 'OWNER_CONTROL', action: 'effort_set', ok: true, changed: res.changed, effort: res.value });
    }
    if (cmd.kind === 'stop_all') {
      const res = store.update((cur) => (cur.length ? { next: [] } : null), 'stop_all');
      if (!res.ok) { await replyOwner('保存状态失败，这次没有生效。'); audit(false, false, res.reason); return frozen({ status: 'OWNER_CONTROL', action: 'stop_all', ok: false }); }
      if (!res.changed) {
        await replyOwner(enabled ? '现在本来就没在盯任何人，对外聊天是停止状态。' : '总开关关着，名单本来就是空的（对外停用中）。');
        audit(true, false); return frozen({ status: 'OWNER_CONTROL', action: 'stop_all', ok: true, changed: false });
      }
      store.log('external_control_stop_all');
      await replyOwner('好，已全部停止：不再盯着任何人，也不会自动回任何外部好友。想重新开始就发「对外 开始 <QQ号>」。');
      audit(true, true); return frozen({ status: 'OWNER_CONTROL', action: 'stop_all', ok: true, changed: true });
    }
    if (!enabled) {
      await replyOwner('对外总开关现在是关闭的（external.enabled=false），不能开始或切换；先让配置启用总开关，再发「对外 开始 <QQ号>」。');
      audit(false, false, 'disabled'); return frozen({ status: 'OWNER_CONTROL', action: cmd.kind, ok: false, reason: 'disabled' });
    }
    if (cmd.kind === 'start' || cmd.kind === 'stop' || cmd.kind === 'switch') {
      const peer = cmd.peer;
      if (!store.isManageable(peer)) { await replyOwner('这个号码不能作为对外好友哦。'); audit(false, false, 'bad_peer'); return frozen({ status: 'OWNER_CONTROL', action: cmd.kind, ok: false }); }
      if ((cmd.kind === 'start' || cmd.kind === 'switch') && typeof store.isBlocked === 'function' && store.isBlocked(peer)) {
        store.log('external_control_blocked_refused');
        await replyOwner(`该好友在拉黑名单里，先发「对外 解封 ${peer}」，解封后才能重新开始。`);
        audit(false, false, 'blocked'); return frozen({ status: 'OWNER_CONTROL', action: cmd.kind, ok: false, reason: 'blocked' });
      }
      if (cmd.kind === 'start') {
        const res = store.update((cur) => (cur.includes(peer) ? null : cur.length >= MAX_ACTIVE_FRIENDS ? { error: 'full' } : { next: [...cur, peer] }), 'start');
        if (!res.ok) {
          if (res.reason === 'full') { await replyOwner(`同时盯着的好友最多 ${MAX_ACTIVE_FRIENDS} 个，先停掉几个吧。`); audit(false, false, 'full'); return frozen({ status: 'OWNER_CONTROL', action: 'start', ok: false }); }
          if (res.reason === 'disabled') { await replyOwner('对外总开关现在是关闭的，开始不了。'); audit(false, false, 'disabled'); return frozen({ status: 'OWNER_CONTROL', action: 'start', ok: false, reason: 'disabled' }); }
          if (res.reason === 'blocked') { await replyOwner(`该好友在拉黑名单里，先发「对外 解封 ${peer}」，解封后才能重新开始。`); audit(false, false, 'blocked'); return frozen({ status: 'OWNER_CONTROL', action: 'start', ok: false, reason: 'blocked' }); }
          await replyOwner('保存状态失败，这次没有生效。'); audit(false, false, res.reason); return frozen({ status: 'OWNER_CONTROL', action: 'start', ok: false });
        }
        if (!res.changed) { await replyOwner(`已经在盯着 ${peer} 了～当前：${store.getActive().join('、') || '无'}`); audit(true, false); return frozen({ status: 'OWNER_CONTROL', action: 'start', ok: true, changed: false }); }
        store.log('external_control_start');
        await replyOwner(`好，开始盯着 ${peer} 了～当前正在盯：${store.getActive().join('、') || '无'}`);
        audit(true, true); return frozen({ status: 'OWNER_CONTROL', action: 'start', ok: true, changed: true });
      }
      if (cmd.kind === 'stop') {
        const res = store.update((cur) => (cur.includes(peer) ? { next: cur.filter((id) => id !== peer) } : null), 'stop_friend');
        if (!res.ok) { await replyOwner('保存状态失败，这次没有生效。'); audit(false, false, res.reason); return frozen({ status: 'OWNER_CONTROL', action: 'stop', ok: false }); }
        if (!res.changed) { await replyOwner(`当前没在盯 ${peer} 哦。正在盯：${store.getActive().join('、') || '无'}`); audit(true, false); return frozen({ status: 'OWNER_CONTROL', action: 'stop', ok: true, changed: false }); }
        store.log('external_control_stop');
        await replyOwner(`好，已停止盯着 ${peer}，不会再自动回 Ta 了。当前正在盯：${store.getActive().join('、') || '无'}`);
        audit(true, true); return frozen({ status: 'OWNER_CONTROL', action: 'stop', ok: true, changed: true });
      }
      // switch
      const res = store.update((cur) => ((cur.length === 1 && cur[0] === peer) ? null : { next: [peer] }), 'switch');
      if (!res.ok) {
        if (res.reason === 'blocked') { await replyOwner(`该好友在拉黑名单里，先发「对外 解封 ${peer}」，解封后才能重新开始。`); audit(false, false, 'blocked'); return frozen({ status: 'OWNER_CONTROL', action: 'switch', ok: false, reason: 'blocked' }); }
        await replyOwner('保存状态失败，这次没有生效。'); audit(false, false, res.reason); return frozen({ status: 'OWNER_CONTROL', action: 'switch', ok: false });
      }
      if (!res.changed) { await replyOwner(`现在本来就只盯着 ${peer} 啦～`); audit(true, false); return frozen({ status: 'OWNER_CONTROL', action: 'switch', ok: true, changed: false }); }
      store.log('external_control_switch');
      await replyOwner(`好，已切换为只盯着 ${peer}，其他人全停啦。`);
      audit(true, true); return frozen({ status: 'OWNER_CONTROL', action: 'switch', ok: true, changed: true });
    }
    audit(false, false, 'unknown'); return frozen({ status: 'OWNER_CONTROL', action: 'invalid', ok: false });
  } catch {
    store.log('external_control_exception');
    audit(false, false, 'exception');
    return frozen({ status: 'OWNER_CONTROL', action: (cmd && cmd.kind) || 'unknown', ok: false, reason: 'internal_error' });
  }
}

/** 常驻控制面的 QQ 事件入口：只处理主号私聊里的严格「对外 …」指令；其它返回 null。 */
export function acceptOwnerControl({ store, evt, adminQq, botLoginQq, replyOwner, getHistory, getStats, reasoning = null, budget = null } = {}) {
  if (!evt || evt.post_type !== 'message' || evt.message_type !== 'private') return null;
  // 所有者账号与机器人登录号都必须合法且事件 self_id 必须精确匹配；缺 botLoginQq 时不再跳过校验。
  if (!isPositiveSafeInt(adminQq) || !isPositiveSafeInt(botLoginQq) || evt.user_id !== adminQq || evt.self_id !== botLoginQq) return null;
  let cmd = null;
  try { cmd = parseOwnerControl(evt.raw_message); } catch { cmd = null; }
  if (!cmd) return null;
  return runControlCommand({ store, cmd, replyOwner, getHistory, getStats, reasoning, budget });
}

// ── 内部会话/主人侧 CLI：不依赖正在运行的桥，按同一状态存储协议读改写名单 ──
function readProfileBridgeConfig() {
  try { return parseProfileBridgeConfig(fs.readFileSync(readProfilePath(), 'utf8')); } catch { return null; }
}

async function cliMain(argv) {
  const [cmd, arg1] = argv;
  const root = process.env.DSH_EXTERNAL_ROOT || DEFAULT_EXTERNAL_WORKSPACE;
  if (cmd === 'unlock') {
    // 仅供操作者确认没有桥/CLI 正在写名单时，手动清理崩溃残留的锁（不做任何自动回收/抢占）。
    const meta = loadExternalPolicy(root);
    const lockFiles = [path.join(meta.root, 'runtime', 'active-friends.lock'), path.join(meta.root, 'runtime', 'external-settings.lock'), path.join(meta.root, 'runtime', 'budget.lock'), path.join(meta.root, 'runtime', 'budget.lock.reap')];
    const removed = []; const skipped = [];
    for (const lockFile of lockFiles) {
      let raw;
      try {
        const st = fs.lstatSync(lockFile);
        if (!st.isFile() || st.isSymbolicLink()) { skipped.push(path.basename(lockFile)); continue; } // 只处理普通锁文件（budget.lock.reap 等目录/链接不动）
        raw = fs.readFileSync(lockFile, 'utf8');
      } catch (e) { if (e && e.code === 'ENOENT') continue; skipped.push(path.basename(lockFile)); continue; }
      // 命令自身强制校验：只有解析出合法 PID 且该进程已确认不存在（ESRCH）的残留锁才允许删除；持有者存活/未知/损坏一律跳过。
      let info = null; try { info = JSON.parse(raw); } catch { info = null; }
      const pid = info && Number.isSafeInteger(info.pid) && info.pid > 0 ? info.pid : null;
      let dead = false;
      if (pid !== null) { try { process.kill(pid, 0); dead = false; } catch (e) { dead = !!(e && e.code === 'ESRCH'); } }
      if (!dead) { skipped.push(path.basename(lockFile)); continue; }
      try { fs.unlinkSync(lockFile); removed.push(path.basename(lockFile)); } catch { skipped.push(path.basename(lockFile)); }
    }
    // 只回报文件基名，不把本机绝对目录结构输出到终端/日志。
    return console.log(JSON.stringify({ ok: true, removed: removed.length > 0, removedFiles: removed, skippedFiles: skipped, lockFiles: lockFiles.map((f) => path.basename(f)) }, null, 2));
  }
  const parsed = readProfileBridgeConfig();
  // 配置缺失/无法解析/非法一律视为 disabled（fail-closed）；CLI 用真实主号/登录号校验，避免写入主号或机器人。
  const configValid = !!(parsed && parsed.adminQq && parsed.botLoginQq && parsed.adminQq !== parsed.botLoginQq);
  const usable = !!(configValid && parsed.enabled === true);
  if (!configValid) {
    // 没有合法的所有者账号与机器人登录号：不构造控制 store（构造器也拒绝缺号），开始/切换一律拒绝，其余命令给固定错误。
    if (cmd === 'start' || cmd === 'switch') return console.log(JSON.stringify({ ok: false, error: 'external.enabled is not confirmed true in profile config; refusing to start', configuredEnabled: parsed ? parsed.enabled : null }, null, 2)), process.exit(1);
    if (cmd === 'effort' || cmd === 'reasoning') {
      if (!arg1) return console.log(JSON.stringify({ ok: true, reasoningEffort: DEFAULT_REASONING_EFFORT, defaultReasoningEffort: DEFAULT_REASONING_EFFORT, options: [...REASONING_EFFORTS] }, null, 2)), process.exit(0);
    }
    return console.log(JSON.stringify({ ok: false, error: 'bridge config invalid' }, null, 2)), process.exit(1);
  }
  const store = createExternalControlStore({ root, adminQq: parsed.adminQq, botLoginQq: parsed.botLoginQq, enabled: usable });
  const reasoning = createReasoningSettings({ root, defaultEffort: parsed?.reasoningEffort || undefined });
  const out = (obj, code = 0) => { console.log(JSON.stringify(obj, null, 2)); process.exit(code); };
  const maskedState = () => ({ active: store.getActive().map(maskIdentity), activeCount: store.getActive().length, blocked: store.getBlocked().map(maskIdentity), blockedCount: store.getBlocked().length });
  const auditOut = (action, res) => { store.audit(action, res.ok, !!res.changed, res.reason || ''); return { ...res, ...maskedState(), configuredEnabled: parsed ? parsed.enabled : null }; };
  if (cmd === 'status' || cmd === 'list') return out({ ok: true, configuredEnabled: parsed ? parsed.enabled : null, ...maskedState(), reasoningEffort: reasoning.get(), defaultReasoningEffort: DEFAULT_REASONING_EFFORT, stateFile: path.basename(store.stateFile), blockedFile: path.basename(store.blockedFile), lastChange: store.getLastChange() });
  if (cmd === 'budget') { const br = runBudgetCli({ argv: argv.slice(1), root }); return out(br.result, br.exitCode); }
  if (cmd === 'blocked' || cmd === 'list-blocked' || cmd === 'blacklist') return out({ ok: true, ...maskedState(), blockedFile: path.basename(store.blockedFile), configuredEnabled: parsed ? parsed.enabled : null });
  if (cmd === 'effort' || cmd === 'reasoning') {
    if (!arg1) return out({ ok: true, reasoningEffort: reasoning.get(), defaultReasoningEffort: DEFAULT_REASONING_EFFORT, options: [...REASONING_EFFORTS] });
    const res = reasoning.set(arg1);
    store.audit('cli_effort', res.ok, !!res.changed, res.reason || '');
    return out({ ...res, reasoningEffort: reasoning.get(), defaultReasoningEffort: DEFAULT_REASONING_EFFORT, options: [...REASONING_EFFORTS] }, res.ok ? 0 : 1);
  }
  if (cmd === 'stop-all') return out(auditOut('cli_stop_all', store.update((cur) => (cur.length ? { next: [] } : null), 'cli_stop_all')));
  const peer = parseQQArg(String(arg1 || ''));
  if (!peer) return out({ ok: false, error: 'usage: dsh-externalctl.mjs status|blocked|stop-all|start <qq>|stop <qq>|switch <qq>|unblock <qq>|effort [low|high|max|off]|budget ...|unlock' }, 2);
  if (cmd === 'unblock') return out(auditOut('cli_unblock', store.unblockPeer(peer)));
  if (!usable && (cmd === 'start' || cmd === 'switch')) return out({ ok: false, error: 'external.enabled is not confirmed true in profile config; refusing to start', configuredEnabled: parsed ? parsed.enabled : null }, 1);
  if ((cmd === 'start' || cmd === 'switch') && store.isBlocked(peer)) return out({ ok: false, error: 'peer is blocked; unblock first', reason: 'blocked', blocked: store.getBlocked(), configuredEnabled: parsed ? parsed.enabled : null }, 1);
  if (cmd === 'start') return out(auditOut('cli_start', store.update((cur) => (cur.includes(peer) ? null : cur.length >= MAX_ACTIVE_FRIENDS ? { error: 'full' } : { next: [...cur, peer] }), 'cli_start')));
  if (cmd === 'stop') return out(auditOut('cli_stop', store.update((cur) => (cur.includes(peer) ? { next: cur.filter((id) => id !== peer) } : null), 'cli_stop')));
  if (cmd === 'switch') return out(auditOut('cli_switch', store.update((cur) => ((cur.length === 1 && cur[0] === peer) ? null : { next: [peer] }), 'cli_switch')));
  return out({ ok: false, error: 'unknown command: ' + String(cmd) }, 2);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  cliMain(process.argv.slice(2)).catch(() => { console.error('externalctl failed: internal_error'); process.exit(1); });
}
