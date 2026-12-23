import { cp, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
export const QQ_BRIDGE_PRESET_ID = 'dsh-qq-bridge';
const SKILLS_DIR_TOKEN = '__DSH_QQ_BRIDGE_SKILLS_DIR__';
export async function installQqBridgePreset(dshHome) {
    const sourceDir = fileURLToPath(new URL('../../agent-presets/dsh-qq-bridge/', import.meta.url));
    const targetDir = join(dshHome, '.agent-presets', QQ_BRIDGE_PRESET_ID);
    const parent = dirname(targetDir);
    await mkdir(parent, { recursive: true });
    // 先在临时目录完整准备好新 preset 并替换占位符，再原子切换到目标位置；
    // 旧目录先改名备份，复制/写入失败时保留旧版本，不再先 rm 再 cp 导致用户修改丢失或目标缺失。
    const stamp = `${process.pid}-${Date.now()}`;
    const tmpDir = `${targetDir}.tmp-${stamp}`;
    let backupDir = null;
    try {
        await cp(sourceDir, tmpDir, { recursive: true });
        const compositionPath = join(tmpDir, 'agent.cordis.yml');
        const composition = await readFile(compositionPath, 'utf8');
        await writeFile(compositionPath, composition.replaceAll(SKILLS_DIR_TOKEN, yamlQuote(join(targetDir, 'skills'))), 'utf8');
        try {
            await lstat(targetDir);
            backupDir = `${targetDir}.bak-${stamp}`;
            await rename(targetDir, backupDir);
        }
        catch (e) { if (!e || e.code !== 'ENOENT') throw e; }
        try { await rename(tmpDir, targetDir); }
        catch (e) { if (backupDir) await rename(backupDir, targetDir).catch(() => undefined); throw e; }
        if (backupDir) await rm(backupDir, { recursive: true, force: true }).catch(() => undefined);
        return { sourceDir, targetDir };
    }
    catch (e) {
        await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
        throw e;
    }
}
function yamlQuote(value) {
    return JSON.stringify(value);
}
