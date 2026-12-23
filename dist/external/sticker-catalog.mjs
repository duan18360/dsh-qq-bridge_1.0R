// 对外表情包白名单目录：只认本机贴纸索引里真实存在、且位于贴纸目录内的图片。
// 安全要点（按代码复核意见加固）：
// 1) 目录构建时一次性把获准文件的字节读入内存并算 SHA-256，此后不再按路径重读磁盘；
//    因此首次解析前换文件/换父目录链接、或核验后发送前换图，都影响不了已冻结的字节。
// 2) 读取走同一文件描述符：open → fstat → 限长 read → close；建库后目录再不可信也不影响快照。
// 3) 模型只能给白名单里的精确 id，不能给路径、URL、文件名、base64、哈希；resolveId 只查内存快照。
// 前提：目录构建时贴纸目录及索引由可信托管者维护，构建过程本身没有恶意并发写入。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const ALLOWED_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);
const MAX_FILE_BYTES = 20 * 1024 * 1024;

function readApprovedFile(realPath) {
  let fd;
  try {
    fd = fs.openSync(realPath, 'r');
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_FILE_BYTES) return null;
    const data = fs.readFileSync(fd);
    if (data.length <= 0 || data.length > MAX_FILE_BYTES) return null; // 按实读字节再限一次
    const sha256 = crypto.createHash('sha256').update(data).digest('hex');
    return { data, sha256, size: data.length };
  } catch { return null; } finally { try { if (fd !== undefined) fs.closeSync(fd); } catch { /* noop */ } }
}

/**
 * @param {{stickerDir: string, indexPath: string}} opts
 */
export function createStickerCatalog({ stickerDir, indexPath } = {}) {
  if (typeof stickerDir !== 'string' || typeof indexPath !== 'string') throw new Error('stickerDir and indexPath required');
  const rootReal = fs.realpathSync(path.resolve(stickerDir));
  const idx = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  const entries = Array.isArray(idx?.entries) ? idx.entries : null;
  if (!entries) throw new Error('sticker index has no entries array');

  const byKey = new Map(); // token -> Set<realPath>
  const idByReal = new Map(); // realPath -> first canonical id
  const records = new Map(); // realPath -> frozen {data:Buffer, sha256, size}
  const addKey = (key, real) => {
    if (!key) return;
    if (!byKey.has(key)) byKey.set(key, new Set());
    byKey.get(key).add(real);
  };
  for (const e of entries) {
    if (!e || typeof e.id !== 'string' || typeof e.file !== 'string') continue;
    const id = e.id.trim();
    const rel = e.file.trim();
    if (!id || !rel || rel.includes('\0') || path.isAbsolute(rel)) continue;
    const candidate = path.resolve(rootReal, rel);
    if (!candidate.startsWith(rootReal + path.sep)) continue; // 必须真在贴纸目录里面
    let real; let st;
    try { real = fs.realpathSync(candidate); st = fs.statSync(real); } catch { continue; }
    if (!real.startsWith(rootReal + path.sep) || !st.isFile()) continue;
    const ext = path.extname(real).toLowerCase();
    if (!ALLOWED_EXT.has(ext)) continue;
    if (!records.has(real)) {
      const read = readApprovedFile(real);
      if (!read) continue; // 打不开/空文件/超限/目录项被换掉：整条不收录
      records.set(real, Object.freeze(read));
    }
    if (!idByReal.has(real)) idByReal.set(real, id);
    const base = path.basename(real);
    addKey(id, real);
    addKey(base, real);
    addKey(base.slice(0, base.length - ext.length), real);
  }

  function snapshotOf(real) {
    const rec = records.get(real);
    if (!rec) return null;
    const id = idByReal.get(real);
    const base = path.basename(real);
    const stem = base.slice(0, base.length - path.extname(base).length);
    // ref 必须唯一指向这个文件（优先 id，其次 filename、stem），用于规范标识与摘要。
    const ref = [id, base, stem].find((cand) => cand && byKey.get(cand)?.size === 1 && byKey.get(cand).has(real));
    if (!ref) return null;
    return Object.freeze({
      id,
      ref,
      fileName: base,
      sha256: rec.sha256,
      bytes: rec.size,
      data: Buffer.from(rec.data), // 本次核验过的字节副本；发送端只能用这份，不再读磁盘
    });
  }

  /**
   * 对外协议用：模型只能给精确 id（不接受文件名、路径、URL、图片数据）。
   * 只接受唯一命中且确实以该 id 登记的那个文件；歧义、未知一律 null。返回的是建库时冻结的已核验字节。
   */
  function resolveId(id) {
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) return null;
    const set = byKey.get(id);
    if (!set || set.size !== 1) return null;
    const real = [...set][0];
    if (idByReal.get(real) !== id) return null;
    return snapshotOf(real);
  }

  /** 仅内部兼容查询（不用于对外模型协议）：按唯一的 id/file/stem 解析；歧义、未知、路径都 null。 */
  function resolve(token) {
    if (typeof token !== 'string') return null;
    const key = token.trim();
    if (!key || key.length > 256 || /[\\/:\0\r\n]/.test(key) || key.includes('..')) return null;
    const set = byKey.get(key);
    if (!set || set.size !== 1) return null;
    return snapshotOf([...set][0]);
  }

  return Object.freeze({ resolve, resolveId, keyCount: byKey.size });
}
