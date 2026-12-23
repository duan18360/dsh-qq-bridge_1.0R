# 对外交流层（可选模块）

本目录是 QQ 桥的可选「对外交流」扩展，用于在同一 OneBot 账号内把所有者私聊与其他会话分开处理。默认关闭；启用前请自行完成目标环境的安全评审和灰度验证。本文不包含任何真实账号、路径或部署情况。

## 角色与路由

- `owner`：由桥配置的管理员 QQ 号与登录机器人号共同认证的私聊，走原桥处理。
- `external`：其余私聊/群聊。只有显式配置的私聊白名单或群白名单才进入对外管线，其余 fail-closed。
- 对外管线只调用原始模型补全，不向模型提供工具；模型输出必须先是严格 JSON，经闸门 `authorize → consume` 后才可交给发送层。
- 纯文本模式严格三字段 `action/codes/final_text`；启用受控表情包后严格四字段，多 `stickers:[{id}]`。拒绝固定模板，不发送模型原文中的拒绝文案。

## 主要模块

| 文件 | 职责 |
|---|---|
| `route-classifier.mjs` | 根据可信事件字段分类 owner/external；缺字段或异常一律停止 |
| `constitution-gate.mjs` | 严格 JSON、硬扫描、一次性令牌、只存元数据的账本 |
| `sticker-catalog.mjs` | 本地白名单目录；建库时读入内存冻结字节与 SHA-256，对外只认精确 id |
| `approved-egress.mjs` | 只消费闸门结果：先文字，失败不发图；贴纸失败不重试不改写 |
| `external-rpc-handler.mjs` | 对外回合编排：缓冲模型输出→闸门→消费→发送；异常 fail-closed |
| `external-dialogue-store.mjs` | 短时对话流水：默认 2MB 上限、按线程裁剪/过期、落盘脱敏 |
| `external-learning-store.mjs` | 候选成长笔记：默认 256KB 上限，超阈值拒绝新增，待内部整理 |
| `external-llm-runner.mjs` | 原始模型调用包装：无工具、限长、超时、严格流协议 |
| `external-workspace.mjs` / `external-bootstrap.mjs` | 工作区与依赖装配；路径不得越出配置的独立工作区 |

后续新增的预算/控制面/回击复核模块同属可选扩展，默认策略应以仓库配置模板为准。

## 配置与数据

- 从仓库配置模板开始，设置 `external.enabled: false`，再按需配置 `workspaceRoot`、白名单、模型 provider/model 等；不要把真实 token、QQ 号或私人路径提交到仓库。
- 对外运行数据应置于独立数据目录（可在 `external-policy.json` 中配置）：对话流水、候选笔记、日志与闸门密钥分开保存，禁止纳入版本控制或发布包。
- `persona/` 需由部署者提供不含个人身份信息的系统提示；运行前确认目录为普通文件且真实路径没有借符号链接逃出允许目录。
- 日志只记录固定事件码，不应记录外部原文、真实账号或令牌。

## 发布前检查

1. 按 `external-policy.json` 配置并限制目录权限；真实密钥只放受保护运行目录。
2. 先用假模型、假 OneBot 传输跑自测，再在隔离环境启用；不要直接对真实联系人灰度。
3. 检查 `git status` 与打包清单，确认没有运行数据、日志、记忆库、截图、账号、个人路径、密钥。
4. 保留上游 MIT 许可与署名；本地修改范围见根目录 `README.md` 与 `THIRD_PARTY_NOTICES.md`。
