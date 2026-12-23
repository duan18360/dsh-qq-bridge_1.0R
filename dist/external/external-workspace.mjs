// 对外专用工作区装配器：所有对外运行数据只能落在配置指定的对外工作区内（默认相对目录 ./data/external，可由部署者覆盖）。
// 读取 config/external-policy.json，严格校验后在 memory/ 下创建对话流水与成长笔记存储；不让配置把文件指到主工作区。
import fs from 'node:fs';
import path from 'node:path';
import { createDialogueStore } from './external-dialogue-store.mjs';
import { createLearningStore } from './external-learning-store.mjs';

export const DEFAULT_EXTERNAL_WORKSPACE = './data/external';

function inside(rootAbs, candidate, label) {
  const resolved = path.resolve(rootAbs, candidate);
  const rel = path.relative(path.resolve(rootAbs), resolved);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`${label} must stay inside external workspace`);
  // 词法检查之外，再验证最近已存在祖先的真实路径仍在工作区真实根内，拒绝 memory/子目录被符号链接或 junction 指到外面。
  const realRoot = fs.realpathSync(path.resolve(rootAbs));
  let probe = resolved;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  const realProbe = fs.realpathSync(probe);
  if (realProbe !== realRoot && !realProbe.startsWith(realRoot + path.sep)) throw new Error(`${label} escapes external workspace via symlink`);
  return resolved;
}

/** 读取并校验对外工作区策略；任何路径指向工作区之外、缺字段或类型不对都直接抛错（fail-closed）。 */
export function loadExternalPolicy(root = DEFAULT_EXTERNAL_WORKSPACE) {
  if (typeof root !== 'string' || !root.trim()) throw new Error('external workspace root required');
  const rootAbs = path.resolve(root);
  const cfgPath = path.join(rootAbs, 'config', 'external-policy.json');
  // 策略文件本身也属于受管文件：拒绝符号链接/非普通文件，并核对真实路径仍在工作区内。
  const cfgStat = fs.lstatSync(cfgPath);
  if (cfgStat.isSymbolicLink() || !cfgStat.isFile()) throw new Error('external policy must be a regular file inside external workspace');
  const realRootForCfg = fs.realpathSync(rootAbs);
  const realCfg = fs.realpathSync(cfgPath);
  if (!realCfg.startsWith(realRootForCfg + path.sep)) throw new Error('external policy escapes external workspace');
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  if (!cfg || cfg.version !== 1) throw new Error('external policy version must be 1');
  if (typeof cfg.workspace !== 'string' || path.resolve(cfg.workspace) !== rootAbs) throw new Error('policy.workspace must equal the external workspace root');
  const d = cfg.dialogues; const l = cfg.learnings;
  if (!d || typeof d !== 'object' || !l || typeof l !== 'object') throw new Error('policy.dialogues/learnings required');
  const dialogueFile = inside(rootAbs, d.file, 'dialogues.file');
  const learningFile = inside(rootAbs, l.file, 'learnings.file');
  // 明确要求运行数据落在 memory 子目录内（不是工作区其他敏感位置）
  inside(path.join(rootAbs, 'memory'), dialogueFile, 'dialogues.file');
  inside(path.join(rootAbs, 'memory'), learningFile, 'learnings.file');
  const logsDir = inside(rootAbs, cfg.logs?.dir ?? path.join(rootAbs, 'logs'), 'logs.dir');
  if (!Number.isSafeInteger(d.ttlDays) || d.ttlDays <= 0) throw new Error('policy.dialogues.ttlDays invalid');
  return Object.freeze({ root: rootAbs, configPath: cfgPath, policy: cfg, dialogueFile, learningFile, logsDir });
}

/** 创建绑定到对外专用工作区的两份记忆存储；不会触碰主人主工作区或主记忆库。 */
export function createExternalWorkspaceMemory(root = DEFAULT_EXTERNAL_WORKSPACE, { now, aliasSecret } = {}) {
  if (typeof aliasSecret !== 'string' || aliasSecret.length < 16) throw new Error('aliasSecret required for external workspace memory');
  const meta = loadExternalPolicy(root);
  const d = meta.policy.dialogues; const l = meta.policy.learnings;
  const ttlMs = d.ttlDays * 24 * 60 * 60 * 1000;
  const dialogueStore = createDialogueStore({
    filePath: meta.dialogueFile,
    aliasSecret,
    ...(now ? { now } : {}),
    hardCapBytes: d.hardCapBytes, highWaterRatio: d.highWaterRatio, ttlMs,
    privateCapBytes: d.privateThreadCapBytes, groupCapBytes: d.groupThreadCapBytes, maxMessageChars: d.maxMessageChars,
  });
  const learningStore = createLearningStore({
    filePath: meta.learningFile,
    ...(now ? { now } : {}),
    hardCapBytes: l.hardCapBytes, highWaterRatio: l.highWaterRatio, maxEntryChars: l.maxEntryChars, maxTags: l.maxTags,
  });
  return Object.freeze({ root: meta.root, policy: meta.policy, dialogueFile: meta.dialogueFile, learningFile: meta.learningFile, logsDir: meta.logsDir, dialogueStore, learningStore });
}

/** 取该工作区内的日志/临时文件路径（以后接线用）；一律禁止跑出工作区。 */
export function externalWorkspacePath(root, relativePath) {
  const meta = loadExternalPolicy(root);
  return inside(meta.root, relativePath, 'external path');
}
