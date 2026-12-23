import { lstat, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
export function updatePermissionDefaultPreset(content, preset = 'workspace-write') {
    if (!['workspace-write', 'danger-full-access'].includes(preset)) throw new Error('permission preset invalid');
    const normalized = normalizeLineEndings(content);
    const lines = normalized.trim() === '' ? [] : normalized.split('\n');
    const valueLine = `  defaultPreset: ${preset}`;
    const permissionStart = findTopLevelKey(lines, 'permission');
    let nextLines;
    if (permissionStart === -1) {
        nextLines = [...trimTrailingBlankLines(lines)];
        if (nextLines.length > 0)
            nextLines.push('');
        nextLines.push('permission:', valueLine);
    }
    else {
        // permission 写成行内 {} / [] 等空值时不能直接在下面追加缩进键（会产生非法 YAML）：先规范成块映射。
        if (/^permission:\s*(\{\s*\}|\[\s*\])?\s*(#.*)?$/.test(lines[permissionStart]) && !/^permission:\s*(#.*)?$/.test(lines[permissionStart])) {
            lines.splice(permissionStart, 1, 'permission:');
        }
        const permissionEnd = findNextTopLevelKey(lines, permissionStart + 1);
        const existing = findIndentedKey(lines, permissionStart + 1, permissionEnd, 2, 'defaultPreset');
        if (existing === -1) {
            nextLines = [
                ...lines.slice(0, permissionStart + 1),
                valueLine,
                ...lines.slice(permissionStart + 1),
            ];
        }
        else {
            nextLines = [
                ...lines.slice(0, existing),
                valueLine,
                ...lines.slice(existing + 1),
            ];
        }
    }
    const next = trimTrailingBlankLines(nextLines).join('\n') + '\n';
    return {
        changed: next !== normalized,
        content: next,
        preview: makePreview(normalized, next),
    };
}
export async function writeSettingsWithBackup(path, nextContent, backupPath) {
    // 只把 ENOENT 当作“没有旧设置”；其他读取错误中止写入；拒绝跟随符号链接。
    let previous = '';
    try {
        const st = await lstat(path);
        if (st.isSymbolicLink())
            throw new Error('settings file refuses symlink');
        previous = await readFile(path, 'utf8');
    }
    catch (e) {
        if (!e || e.code !== 'ENOENT')
            throw e;
    }
    await mkdir(dirname(path), { recursive: true });
    await mkdir(dirname(backupPath), { recursive: true });
    // 先落备份（0600），再写同目录临时文件并原子替换，避免中断留下截断配置或“新设置已生效但备份没写成”。
    await writeFile(backupPath, previous, { encoding: 'utf8', mode: 0o600, flag: 'w' });
    const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, nextContent, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await rename(tmp, path);
    return backupPath;
}
function findTopLevelKey(lines, key) {
    const pattern = new RegExp(`^${escapeRegExp(key)}:\\s*.*$`);
    return lines.findIndex((line) => pattern.test(line));
}
function findNextTopLevelKey(lines, from) {
    for (let i = from; i < lines.length; i++) {
        if (/^[^\s#][^:]*:\s*.*$/.test(lines[i]))
            return i;
    }
    return lines.length;
}
function findIndentedKey(lines, from, to, indent, key) {
    const pattern = new RegExp(`^\\s{${indent}}${escapeRegExp(key)}:\\s*.*$`);
    for (let i = from; i < to; i++) {
        if (pattern.test(lines[i]))
            return i;
    }
    return -1;
}
function makePreview(before, after) {
    if (before === after)
        return '(no changes)';
    // 安全预览：不回显 settings.yaml 其它配置原文，只说明被修改的键。
    return ['--- settings.yaml（预览已脱敏）', '变更涉及配置项: permission.defaultPreset'].join('\n');
}
function normalizeLineEndings(input) {
    return input.replace(/\r\n/g, '\n');
}
function trimTrailingBlankLines(lines) {
    const next = [...lines];
    while (next.length > 0 && next[next.length - 1] === '')
        next.pop();
    return next;
}
function escapeRegExp(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
