/** Routes DSH human-interaction requests through the QQ command channel. */
export class QqInteractionBridge {
    outbound;
    commandPrefix;
    authorizedSenders = new Set();
    allowGroup = false;
    allowedGroups = new Set();
    agentTargets = new WeakMap();
    pendingByTarget = new Map();
    constructor(outbound, commandPrefix = '', auth = {}) {
        this.outbound = outbound;
        this.commandPrefix = commandPrefix;
        auth = auth && typeof auth === 'object' ? auth : {};
        // 只有部署者本人（admin）与显式 allowlist 内的账号可以回答审批/提问；未配置任何授权账号时默认全部拒绝（fail-closed）。
        for (const id of [auth.adminQq, auth.adminId, ...(Array.isArray(auth.allowlist) ? auth.allowlist : [])]) {
            if (typeof id === 'number' && Number.isSafeInteger(id) && id > 0) this.authorizedSenders.add(String(id));
            else if (typeof id === 'string' && id.trim() !== '') this.authorizedSenders.add(id.trim());
        }
        // 审批/提问路由默认只在私聊可用；群聊目标必须由部署者显式开启 allowGroup 且把群号加入 allowedGroups，避免审批详情/工具名/问题泄露到群里。
        this.allowGroup = auth.allowGroup === true;
        for (const gid of Array.isArray(auth.allowedGroups) ? auth.allowedGroups : []) {
            if (typeof gid === 'number' && Number.isSafeInteger(gid) && gid > 0) this.allowedGroups.add(String(gid));
            else if (typeof gid === 'string' && gid.trim() !== '') this.allowedGroups.add(gid.trim());
        }
    }
    isAuthorizedSender(userId) {
        if (typeof userId !== 'number' && typeof userId !== 'string') return false;
        return this.authorizedSenders.has(String(userId));
    }
    bindAgent(sessionKey, agent) {
        if (typeof agent !== 'object' || agent === null)
            return;
        const target = targetFromSessionKey(sessionKey);
        if (target) {
            if (target.scope === 'group' && !(this.allowGroup && this.allowedGroups.has(String(target.targetId)))) {
                this.agentTargets.delete(agent); // 群聊交互默认关闭：同时清除旧绑定，避免沿用之前的私聊目标误投
                return;
            }
            const existing = this.agentTargets.get(agent);
            if (existing && targetKey(existing) !== targetKey(target)) {
                this.agentTargets.delete(agent);
                throw new Error('QQ interaction agent is already bound to a different target');
            }
            this.agentTargets.set(agent, target);
        }
    }
    register(ctx) {
        const disposers = [];
        if (ctx.on) {
            disposers.push(ctx.on('approval/request', (request, next) => {
                if (!this.targetForAgent(request.agent))
                    return next();
                return this.askApproval(request);
            }, { prepend: true }));
        }
        if (ctx.inject) {
            const fiber = ctx.inject(['userQuestions'], (childCtx) => {
                this.registerUserQuestions(childCtx, disposers);
            }, 'dsh-qq-bridge.userQuestions');
            if (fiber && typeof fiber === 'object' && typeof fiber.dispose === 'function') {
                disposers.push(() => fiber.dispose());
            }
        }
        else {
            this.registerUserQuestions(ctx, disposers);
        }
        return () => {
            for (const dispose of disposers.splice(0))
                dispose();
            for (const [key, pending] of this.pendingByTarget) {
                this.pendingByTarget.delete(key);
                pending.reject(new Error('QQ interaction bridge disposed'));
            }
        };
    }
    registerUserQuestions(ctx, disposers) {
        const userQuestions = ctx.userQuestions;
        if (userQuestions) {
            const originalAsk = userQuestions.ask.bind(userQuestions);
            const wrappedAsk = (request) => {
                if (request.agent !== undefined && this.targetForAgent(request.agent)) {
                    return this.askUser(request);
                }
                return originalAsk(request);
            };
            userQuestions.ask = wrappedAsk;
            disposers.push(() => {
                if (userQuestions.ask === wrappedAsk)
                    userQuestions.ask = originalAsk;
            });
        }
    }
    async handle(ctx) {
        const targetId = ctx.scope === 'private' ? ctx.userId : ctx.groupId;
        if (targetId === undefined)
            return false;
        // 授权校验必须发生在任何状态变更（删除 pending、resolve）之前：群聊里围观者/其他机器人/陌生账号不能替所有者批准工具调用或代答问题。
        if (!this.isAuthorizedSender(ctx.userId))
            return false;
        const key = targetKey({ scope: ctx.scope, targetId });
        const pending = this.pendingByTarget.get(key);
        if (!pending)
            return false;
        // 先按类型安全地解析（不接受非字符串载荷），再消费一次性 pending；避免畸形载荷让 Promise 悬挂。
        const payload = typeof ctx.payload === 'string' ? ctx.payload : '';
        let resolved;
        try {
            resolved = pending.kind === 'approval'
                ? resolveApproval(payload)
                : resolveAskUser(payload, pending.questions, pending.choices);
        }
        catch {
            this.pendingByTarget.delete(key);
            cleanupPending(pending);
            pending.reject(new Error('QQ interaction payload invalid'));
            return false;
        }
        this.pendingByTarget.delete(key);
        cleanupPending(pending);
        if (pending.kind === 'approval') {
            pending.resolve(resolved);
            await ctx.respond('已收到确认，Agent 会继续处理。');
            return true;
        }
        pending.resolve(resolved);
        await ctx.respond('已收到回复，Agent 会继续处理。');
        return true;
    }
    async askApproval(request) {
        if (request?.signal?.aborted)
            return 'cancelled';
        const target = this.targetForAgent(request.agent);
        if (!target)
            return 'unavailable';
        const choices = [
            { index: 1, questionId: 'approval', label: '允许一次' },
            { index: 2, questionId: 'approval', label: '拒绝' },
        ];
        const answer = this.wait(target, {
            kind: 'approval',
            choices,
            signal: request.signal,
        });
        if (!answer.pendingRef) return await answer;
        await this.sendPrompt(target, formatApprovalRequest(request, choices, this.commandPrefix), answer.pendingRef);
        return await answer;
    }
    async askUser(request) {
        if (request?.signal?.aborted)
            throw new Error('ask_user_question was aborted before the user answered');
        const target = this.targetForAgent(request.agent);
        if (!target)
            throw new Error('QQ interaction bridge has no target for this agent');
        const choices = enumerateChoices(request.questions);
        const answer = this.wait(target, {
            kind: 'ask-user',
            questions: request.questions,
            choices,
            signal: request.signal,
        });
        if (!answer.pendingRef) return await answer;
        await this.sendPrompt(target, formatAskUserRequest(request.questions, choices, this.commandPrefix), answer.pendingRef);
        return await answer;
    }
    async sendPrompt(target, text, expectedPending = null) {
        try {
            await this.outbound(target.scope, target.targetId, text);
        }
        catch (err) {
            const key = targetKey(target);
            const pending = this.pendingByTarget.get(key);
            // 只有当目标当前 pending 与本次提示对应的对象严格相等时才清理；expectedPending 为空时不清理任何 pending。
            if (pending && expectedPending && pending === expectedPending) {
                this.pendingByTarget.delete(key);
                cleanupPending(pending);
                pending.reject(err);
            }
            throw err;
        }
    }
    wait(target, spec) {
        const key = targetKey(target);
        const existing = this.pendingByTarget.get(key);
        if (existing) {
            cleanupPending(existing);
            existing.reject(new Error('a newer QQ interaction request replaced this pending request'));
        }
        let pendingRef = null;
        const answer = new Promise((resolve, reject) => {
            const pending = { ...spec, resolve, reject };
            const onAbort = () => {
                if (this.pendingByTarget.get(key) === pending)
                    this.pendingByTarget.delete(key);
                cleanupPending(pending);
                if (pending.kind === 'approval')
                    pending.resolve('cancelled');
                else
                    pending.reject(new Error('ask_user_question was aborted before the user answered'));
            };
            pending.onAbort = onAbort;
            const settleAborted = () => {
                cleanupPending(pending);
                if (pending.kind === 'approval')
                    resolve('cancelled');
                else
                    reject(new Error('ask_user_question was aborted before the user answered'));
            };
            // signal 在 wait() 调用前已经 aborted：立即按取消路径结算，不建立 pending、也不发送提示。
            if (spec.signal?.aborted) { settleAborted(); return; }
            pending.signal?.addEventListener('abort', onAbort, { once: true });
            // 注册监听与检查之间 signal 同步变成 aborted 的竞态：再检查一次并立即结算。
            if (spec.signal?.aborted) { settleAborted(); return; }
            this.pendingByTarget.set(key, pending);
            pendingRef = pending;
        });
        answer.pendingRef = pendingRef;
        return answer;
    }
    targetForAgent(agent) {
        if (typeof agent !== 'object' || agent === null)
            return undefined;
        return this.agentTargets.get(agent);
    }
}
export function formatApprovalRequest(request, choices, commandPrefix = '') {
    return [
        'Agent 需要确认:',
        `工具: ${request.toolName}`,
        ...request.reason ? [`原因: ${request.reason}`] : [],
        '',
        ...choices.map((choice) => `${choice.index}. ${choice.label}`),
        '',
        `请回复“指令前缀 + 编号”，例如 ${formatCommandExample(commandPrefix, '1')} 或 ${formatCommandExample(commandPrefix, '2')}。`,
    ].join('\n');
}
export function formatAskUserRequest(questions, choices, commandPrefix = '') {
    const lines = ['Agent 需要你的回复:'];
    for (const question of questions) {
        lines.push('', question.header ? `${question.header}: ${question.question}` : question.question);
        if (question.detail)
            lines.push(question.detail);
        const ownChoices = choices.filter((choice) => choice.questionId === question.id);
        for (const choice of ownChoices) {
            const option = question.options?.find((candidate) => candidate.label === choice.label);
            lines.push(`${choice.index}. ${choice.label}${option?.description ? ` - ${option.description}` : ''}`);
        }
    }
    lines.push('', `请回复“指令前缀 + 编号”，例如 ${formatCommandExample(commandPrefix, '1')}；也可以直接回复自定义内容。`);
    return lines.join('\n');
}
export function resolveAskUser(payload, questions, choices) {
    const selectedNumbers = parseSelectedNumbers(payload);
    if (selectedNumbers.length === 0) {
        const [first, ...rest] = questions;
        return {
            answers: [
                ...(first ? [{ id: first.id, selected: [], custom: payload }] : []),
                ...rest.map((question) => ({ id: question.id, selected: [] })),
            ],
        };
    }
    return {
        answers: questions.map((question) => ({
            id: question.id,
            selected: choices
                .filter((choice) => choice.questionId === question.id && selectedNumbers.includes(choice.index))
                .map((choice) => choice.label),
        })),
    };
}
export function resolveApproval(payload) {
    const [selected] = parseSelectedNumbers(payload);
    if (selected === 1)
        return 'allowed-once';
    return 'rejected';
}
function enumerateChoices(questions) {
    const choices = [];
    for (const question of questions) {
        for (const option of question.options ?? []) {
            choices.push({ index: choices.length + 1, questionId: question.id, label: option.label });
        }
    }
    return choices;
}
function parseSelectedNumbers(payload) {
    if (typeof payload !== 'string')
        return [];
    const trimmed = payload.trim();
    if (!/^\d+(?:[\s,，、]+\d+)*$/.test(trimmed))
        return [];
    return trimmed
        .split(/[\s,，、]+/)
        .map((part) => Number(part))
        .filter((value) => Number.isInteger(value) && value > 0);
}
function targetFromSessionKey(sessionKey) {
    const sep = sessionKey.indexOf(':');
    if (sep <= 0)
        return undefined;
    const scope = sessionKey.slice(0, sep);
    const id = sessionKey.slice(sep + 1);
    if ((scope !== 'private' && scope !== 'group') || !id)
        return undefined;
    return { scope, targetId: id };
}
function targetKey(target) {
    return `${target.scope}:${target.targetId}`;
}
function cleanupPending(pending) {
    if (pending.signal && pending.onAbort)
        pending.signal.removeEventListener('abort', pending.onAbort);
}
function formatCommandExample(commandPrefix, payload) {
    const prefix = commandPrefix.trim();
    return prefix ? `${prefix} ${payload}` : payload;
}
