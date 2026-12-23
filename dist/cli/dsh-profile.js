import { lstat, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
const BRIDGE_ID = 'dsh-qq-bridge';
const PERMISSION_ID = 'permission';
const QQ_BRIDGE_PRESET_ID = 'dsh-qq-bridge';
export function buildBridgeInsertItem(cfg) {
    if (typeof cfg.pluginName !== 'string' || !cfg.pluginName || /[\r\n]/.test(cfg.pluginName)) throw new Error('pluginName invalid');
    if (!Number.isSafeInteger(cfg.adminQq) || cfg.adminQq <= 0 || cfg.adminQq > 9_999_999_999_999_99) throw new Error('adminQq invalid');
    if (typeof cfg.provider !== 'string' || !/^[A-Za-z0-9_.:@/-]{1,80}$/.test(cfg.provider) || typeof cfg.model !== 'string' || !/^[A-Za-z0-9_.:@/-]{1,120}$/.test(cfg.model)) throw new Error('provider/model invalid');
    if (cfg.selfLogEnabled && (typeof cfg.selfLogPath !== 'string' || !cfg.selfLogPath || /[\r\n]/.test(cfg.selfLogPath))) throw new Error('selfLogPath required and must be single-line');
    const selfLog = cfg.selfLogEnabled
        ? [
            '        selfLogInput:',
            '          enabled: true',
            `          logPath: ${yamlQuote(cfg.selfLogPath)}`,
            '          pollIntervalMs: 1000',
            '          replayOnStart: false',
        ]
        : [
            '        selfLogInput:',
            '          enabled: false',
        ];
    return [
        `    - id: ${BRIDGE_ID}`,
        `      name: ${yamlQuote(cfg.pluginName)}`,
        '      config:',
        '        enabled: true',
        '        platform: napcat',
        '        napcat:',
        `          wsUrl: ${yamlQuote(cfg.wsUrl)}`,
        `          token: ${yamlQuote(cfg.token)}`,
        '        access:',
        `          adminQq: ${cfg.adminQq}`,
        '          allowlist: []',
        `          commandPrefix: ${yamlQuote(cfg.commandPrefix)}`,
        '          mode: whitelist',
        '        agent:',
        `          provider: ${yamlQuote(cfg.provider)}`,
        `          model: ${yamlQuote(cfg.model)}`,
        `          cwd: ${yamlQuote(cfg.cwd)}`,
        `          preset: ${QQ_BRIDGE_PRESET_ID}`,
        '          streamReasoning: false',
        '          maxMessageLength: 4500',
        '          ackMessage: 收到，正在处理...',
        '          qqReplyStyleSkill:',
        '            enabled: true',
        '            skillName: qq-session-reply-style',
        '        shell:',
        '          enabled: false',
        ...selfLog,
    ].join('\n');
}
export function buildOfficialBridgeInsertItem(cfg) {
    if (typeof cfg.pluginName !== 'string' || !cfg.pluginName || /[\r\n]/.test(cfg.pluginName)) throw new Error('pluginName invalid');
    if (typeof cfg.provider !== 'string' || !/^[A-Za-z0-9_.:@/-]{1,80}$/.test(cfg.provider) || typeof cfg.model !== 'string' || !/^[A-Za-z0-9_.:@/-]{1,120}$/.test(cfg.model)) throw new Error('provider/model invalid');
    return [
        `    - id: ${BRIDGE_ID}`,
        `      name: ${yamlQuote(cfg.pluginName)}`,
        '      config:',
        '        enabled: true',
        '        platform: official',
        '        official:',
        `          appId: ${yamlQuote(cfg.appId)}`,
        `          appSecret: ${yamlQuote(cfg.appSecret)}`,
        `          adminOpenId: ${yamlQuote(cfg.adminOpenId)}`,
        `          allowlistOpenIds: ${yamlStringArray(cfg.allowlistOpenIds)}`,
        `          sandbox: ${cfg.sandbox ? 'true' : 'false'}`,
        '        access:',
        '          adminQq: 0',
        '          allowlist: []',
        `          commandPrefix: ${yamlQuote(cfg.commandPrefix)}`,
        '          mode: whitelist',
        '        notifications:',
        '          agentReply:',
        '            enabled: false',
        '        agent:',
        `          provider: ${yamlQuote(cfg.provider)}`,
        `          model: ${yamlQuote(cfg.model)}`,
        `          cwd: ${yamlQuote(cfg.cwd)}`,
        `          preset: ${QQ_BRIDGE_PRESET_ID}`,
        '          streamReasoning: false',
        '          maxMessageLength: 4500',
        '          ackMessage: 收到，正在处理...',
        '          qqReplyStyleSkill:',
        '            enabled: true',
        '            skillName: qq-session-reply-style',
        '        shell:',
        '          enabled: false',
        '        selfLogInput:',
        '          enabled: false',
    ].join('\n');
}
export function updateSetupProfilePatch(content, bridgeItem) {
    const normalized = normalizeLineEndings(content);
    const withBridge = updateProfilePatch(normalized, bridgeItem, BRIDGE_ID);
    // 不再无条件删除用户自己的 permission 插入项：保持现有 settings.yaml 时不得改动原有权限配置。
    const cleaned = { content: withBridge.content, action: 'unchanged' };
    const changed = cleaned.content !== normalized;
    return {
        changed,
        content: cleaned.content,
        preview: makePreview(normalized, cleaned.content),
        action: changed
            ? withBridge.action === 'replaced' || cleaned.action === 'replaced'
                ? 'replaced'
                : 'added'
            : 'unchanged',
    };
}
export function removeInsertItem(content, itemId) {
    const normalized = normalizeLineEndings(content);
    let lines = normalized.split('\n');
    let removed = false;
    while (true) {
        const insertRanges = findTopLevelInsertRanges(lines);
        let found = false;
        for (const range of insertRanges) {
            const existing = findInsertItem(lines, range.start + 1, range.end, itemId);
            if (!existing)
                continue;
            lines = [...lines.slice(0, existing.start), ...lines.slice(existing.end)];
            removed = true;
            found = true;
            break;
        }
        if (!found)
            break;
    }
    if (removed)
        lines = removeEmptyInsertBlocks(lines);
    const next = trimTrailingBlankLines(lines).join('\n') + '\n';
    return {
        changed: removed,
        content: next,
        preview: makePreview(normalized, next),
        action: removed ? 'replaced' : 'unchanged',
    };
}
function removeEmptyInsertBlocks(lines) {
    let next = [...lines];
    const ranges = findTopLevelInsertRanges(next);
    for (let i = ranges.length - 1; i >= 0; i--) {
        const range = ranges[i];
        const hasContent = next.slice(range.start + 1, range.end).some((line) => line.trim() !== '');
        if (hasContent)
            continue;
        next = [...next.slice(0, range.start), ...next.slice(range.end)];
    }
    return next;
}
export function updateProfilePatch(content, item, itemId = BRIDGE_ID) {
    const normalized = normalizeLineEndings(content);
    if (normalized.trim() === '[]' || normalized.trim() === '') {
        const next = ['- insert:', ...item.split('\n')].join('\n') + '\n';
        return {
            changed: next !== normalized,
            content: next,
            preview: makePreview(normalized, next),
            action: 'added',
        };
    }
    const lines = normalized.split('\n');
    const insertRanges = findTopLevelInsertRanges(lines);
    for (const range of insertRanges) {
        const existing = findInsertItem(lines, range.start + 1, range.end, itemId);
        if (!existing)
            continue;
        const replacement = item.split('\n');
        const nextLines = [
            ...lines.slice(0, existing.start),
            ...replacement,
            ...lines.slice(existing.end),
        ];
        const next = trimTrailingBlankLines(nextLines).join('\n') + '\n';
        return {
            changed: next !== normalized,
            content: next,
            preview: makePreview(normalized, next),
            action: next === normalized ? 'unchanged' : 'replaced',
        };
    }
    if (insertRanges.length > 0) {
        const range = insertRanges[insertRanges.length - 1];
        const insertAt = range.end;
        const nextLines = [
            ...lines.slice(0, insertAt),
            ...item.split('\n'),
            ...lines.slice(insertAt),
        ];
        const next = trimTrailingBlankLines(nextLines).join('\n') + '\n';
        return {
            changed: next !== normalized,
            content: next,
            preview: makePreview(normalized, next),
            action: 'added',
        };
    }
    const base = trimTrailingBlankLines(lines);
    if (base.length > 0 && base[base.length - 1] !== '')
        base.push('');
    base.push('- insert:', ...item.split('\n'));
    const next = base.join('\n') + '\n';
    return {
        changed: next !== normalized,
        content: next,
        preview: makePreview(normalized, next),
        action: 'added',
    };
}
export async function writeProfilePatchWithBackup(path, nextContent, backupPath) {
    // 只把 ENOENT 当“无旧文件”；拒绝符号链接；先写备份再原子替换目标，均使用 0600 权限。
    let previous = '[]\n';
    try {
        const st = await lstat(path);
        if (st.isSymbolicLink())
            throw new Error('profile path refuses symlink');
        previous = await readFile(path, 'utf8');
    }
    catch (e) {
        if (!e || e.code !== 'ENOENT')
            throw e;
    }
    await mkdir(dirname(path), { recursive: true });
    await mkdir(dirname(backupPath), { recursive: true });
    try { if ((await lstat(backupPath)).isSymbolicLink()) throw new Error('backup path refuses symlink'); } catch (e) { if (e && e.code !== 'ENOENT') throw e; }
    await writeFile(backupPath, previous, { encoding: 'utf8', mode: 0o600, flag: 'w' });
    const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, nextContent, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await rename(tmp, path);
    return backupPath;
}
function findTopLevelInsertRanges(lines) {
    const starts = [];
    for (let i = 0; i < lines.length; i++) {
        if (/^-\s+insert:\s*$/.test(lines[i]))
            starts.push(i);
    }
    return starts.map((start, idx) => ({
        start,
        end: idx + 1 < starts.length
            ? Math.min(starts[idx + 1], findNextTopLevelEntry(lines, start + 1))
            : findNextTopLevelEntry(lines, start + 1),
    }));
}
function findNextTopLevelEntry(lines, from) {
    for (let i = from; i < lines.length; i++) {
        if (/^-\s+\S/.test(lines[i]))
            return i;
    }
    return lines.length;
}
function findInsertItem(lines, from, to, itemId) {
    for (let i = from; i < to; i++) {
        const match = new RegExp(`^(\\s*)-\\s+id:\\s+${escapeRegExp(itemId)}\\s*$`).exec(lines[i]);
        if (!match)
            continue;
        const indent = match[1].length;
        if (indent === 0)
            continue;
        let end = i + 1;
        while (end < to) {
            const line = lines[end];
            if (line.trim() === '') {
                end += 1;
                continue;
            }
            const nextIndent = line.match(/^\s*/)?.[0].length ?? 0;
            if (nextIndent <= indent && line.trimStart().startsWith('- '))
                break;
            end += 1;
        }
        return { start: i, end };
    }
    return null;
}
function makePreview(before, after) {
    if (before === after)
        return '(no changes)';
    // 安全预览：绝不回显包含 token/appSecret/wsUrl/cwd/adminQq 的 YAML 原文，只给出脱敏摘要。
    const keys = new Set();
    for (const line of `${before}\n${after}`.split('\n')) {
        const m = /^\s*(?:-\s+)?([A-Za-z][A-Za-z0-9_]*)\s*:/.exec(line);
        if (m && !['id', 'name'].includes(m[1])) keys.add(m[1]);
    }
    return ['--- cordis.patch.yml（预览已脱敏）', '变更涉及配置项: ' + ([...keys].join(', ') || '(结构或格式调整)')].join('\n');
}
function commonPrefixLength(a, b) {
    let i = 0;
    while (i < a.length && i < b.length && a[i] === b[i])
        i += 1;
    return i;
}
function commonSuffixLength(a, b, prefix) {
    let i = 0;
    while (a.length - 1 - i >= prefix && b.length - 1 - i >= prefix && a[a.length - 1 - i] === b[b.length - 1 - i]) {
        i += 1;
    }
    return i;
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
function yamlQuote(value) {
    return JSON.stringify(value);
}
function yamlStringArray(values) {
    return `[${values.map((value) => yamlQuote(value)).join(', ')}]`;
}
function escapeRegExp(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
