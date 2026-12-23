/**
 * 安全门:白名单 + 指令前缀过滤。
 */
export class AccessGate {
    opts;
    constructor(opts) {
        this.opts = opts;
    }
    /**
     * 是否允许这条消息进入 router。
     * whitelist 模式仅放行 admin + allowlist;open 模式放行任何人。
     * 群聊默认也受白名单约束(避免陌生人在群里触发)。
     */
    allow(evt) {
        // 群聊默认关闭（NapCat 与官方平台两条路径一致）：只有显式开启 allowGroups 且群号在 groupAllowlist 内才放行群消息。
        if (evt && evt.message_type === 'group') {
            const list = this.opts.groupAllowlist;
            if (!(this.opts.allowGroups === true && Array.isArray(list) && list.includes(evt.group_id)))
                return false;
        }
        if (this.opts.mode === 'open')
            return true;
        const adminId = this.opts.adminId ?? this.opts.adminQq;
        return evt.user_id === adminId || this.opts.allowlist.includes(evt.user_id);
    }
    /** 是否为所有者本人（管理员）。白名单好友只能聊天，不能执行改目录/权限/模型/shell 等管理指令。 */
    isAdmin(evt) {
        const adminId = this.opts.adminId ?? this.opts.adminQq;
        return adminId !== undefined && adminId !== null && adminId !== '' && adminId !== 0 && !!evt && evt.user_id === adminId;
    }
    /**
     * 剥离指令前缀,返回剩余有效载荷;若不以前缀开头返回 null。
     * commandPrefix 为空时返回整条消息,由白名单决定是否放行。
     */
    stripPrefix(text) {
        const trimmed = text.trim();
        if (this.opts.commandPrefix === '')
            return trimmed;
        if (!trimmed.startsWith(this.opts.commandPrefix))
            return null;
        return trimmed.slice(this.opts.commandPrefix.length).trim();
    }
}
