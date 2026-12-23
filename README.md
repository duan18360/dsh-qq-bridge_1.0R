# dsh-qq-bridge 1.0R（DSH QQ 桥 · 本地适配分支）

![License: MIT](https://img.shields.io/badge/license-MIT-green) ![Node](https://img.shields.io/badge/node-%3E%3D20-blue)

**一句话介绍**：把 QQ 接到 DeepSeek Harness（DSH）上的本地桥接插件——既能让你在 QQ 私聊里和自己的 Agent 助手对话，也能把“对外交流”（和其他好友/群聊）与所有者控制彻底分开，默认只信任你本人。

> 本仓库基于开源项目 `@yachangchang/dsh-qq-bridge` 1.0.6（作者 **TomoyoNatsume**，MIT License）做本地适配、安全加固与功能扩展，并按 MIT License 开源发布。原始版权归原作者所有；本地修改同样以 MIT 发布。详见 [LICENSE](LICENSE)、[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) 和 [DEPENDENCY_LICENSES.md](DEPENDENCY_LICENSES.md)。
>
> ⚠️ 这是面向自托管用户的技术组件，不是开箱即用的公共机器人。使用前请阅读文末的[免责声明与风险告知](#免责声明与风险告知)及[部署安全责任边界](#部署安全责任边界)。

---

## 功能特性

### 1. QQ 连接层
- **NapCat / OneBot 正向 WebSocket**：连接本机或远程 OneBot 端点，断线自动重连、保活探测、登录状态检测。
- **腾讯 QQ 官方机器人平台**（`platform: official`）：支持官方 AppID/AppSecret 接入与扫码式管理员配对绑定。
- **连接安全**：OneBot 客户端强制要求 Token；只允许 `ws://` 回环地址或 `wss://`；非回环端点 Token 至少 32 位；配置 schema 同样强制校验。
- **可选的 NapCat 辅助**：CLI 可引导安装/启动 NapCat、写入 OneBot 配置、扫码登录；NapCat 自身是独立第三方项目，本仓库不分发它。

### 2. 所有者私聊 Agent 助手
- 在管理员本人私聊里与 DSH Agent 正常对话，支持分段/流式回发、引用回复、“正在输入”状态。
- 支持 QQ 回复风格技能（`qq-session-reply-style`）、可选的语音合成与表情包辅助（默认关闭，需显式配置）。
- 管理指令（仅管理员本人私聊可用）：`/help`、`/models`、`/model <id>`、`/reasoningEff <low|medium|high|max|off>`、`/new-session`、`/permissions`、`/permission [preset]`、`/dir <目录>`。
- 可选的 Agent 回复主动通知、定时任务（由控制块创建）、自定义记忆存储。

### 3. 白名单与访问控制（多层防护）
| 层级 | 默认行为 | 说明 |
|---|---|---|
| 聊天准入 | `access.mode=whitelist` | 只放行管理员 `adminQq`（官方平台为 `adminOpenId`）+ `access.allowlist` / `official.allowlistOpenIds` 中的账号；`open` 需显式开启 |
| 管理指令 | 仅管理员本人 | `/dir`、`/model`、`/reasoningEff`、`/permission`、`/new-session`、shell 等对白名单好友一律拒绝；Agent 控制块只在所有者私聊且带 `ownerQq` 校验时执行 |
| 群聊 | **默认关闭** | 必须同时满足 `external.enabled=true` + `external.allowGroups=true` + 群号在 `external.groupAllowlist` 中才进入对外层；群里的审批/提问交互默认不绑定、不发送 |
| 对外私聊（其他人） | 动态名单 | 唯一放行依据是所有者通过「对外 开始/停止」维护的 `activeFriends`；黑名单优先；解封后强制清空旧线程；`allowAllPrivate`/配置 allowlist 不能绕过动态名单 |
| 指令前缀 | 可空 | `access.commandPrefix` 可再加一层前缀过滤；为空时按账号白名单放行 |
| 对外敏感信息 | 强制非空词表 | 对外模型的脱敏词表生产装配要求非空；贴纸只认白名单目录索引中的精确 ID |
| Token / 凭据 | 强制 | 不内置真实凭据；使用占位符配置，配置/备份文件权限 `0600` |

### 4. 对外交流层（与其他人的交互，可选，默认关闭）
- 同一 QQ 账号内双管线隔离：管理员私聊走原 Agent；其他被授权的私聊/群聊走独立「对外交流层」。
- **无工具的模型调用 → 严格 JSON 输出 → 确定性闸门（硬扫描/敏感词/回击审校）→ 一次性令牌消费 → 受控发送**，模型无法调用工具、无法直接触达文件或所有者记忆。
- 支持允许/拒绝/静默/通知所有者/回击并拉黑等策略；一次性票据和来源代次（epoch）防重放、防旧回合发出。
- 动态好友名单：所有者在私聊发送 `对外 帮助` 查看全部命令，例如 `对外 状态`、`对外 开始 <QQ>`、`对外 停止 <QQ>`、`对外 停止全部`、`对外 拉黑列表`、`对外 解封 <QQ>`、`对外 推理 <档位>`、`对外 额度` 等。
- 群聊对外接入（需显式开启）：独立群白名单 + 全局开关检查 + 同线程串行处理。
- 对外对话流水、候选成长笔记独立存放在对外工作区（默认 `./data/external`），不混入所有者主记忆；默认对数字账号、Token、Authorization 等敏感内容脱敏。
- Token 预算与硬停止：每日/好友级预算上限、限速窗口、并发调用上限、预算提醒与 `对外 恢复` 控制。
- 可选的表情包目录（本地索引 + 字节哈希冻结）与回击复核；所有外部输入都按不可信文本处理。

### 5. 隐私、日志与运维安全
- 源码不包含任何真实 QQ 号、路径、昵称、API Key、密码或私人设备地址；`.env.example` 仅含占位符。
- 运行时数据、数据库、日志、备份、`.env`、`*.local.*` 都已写入 `.gitignore`，不应提交到仓库。
- 日志与错误默认脱敏：不回显 Token、wsUrl、本机绝对路径、QQ 列表、原始异常或原始命令输出；调试日志默认关闭且有大小上限。
- 配置预览仅显示变更键名，不回显凭据与完整配置；CLI 状态/黑名单输出使用掩码标识。
- 文件写入采用原子替换并拒绝符号链接；任务/会话/队列/存储有资源上限。

---

## 安装要求

- **Node.js ≥ 20**（本仓库为纯 JavaScript 运行产物，无需 TypeScript 编译）
- **DeepSeek Harness（DSH）** `^0.3.0-rc.2`（或兼容的新版本）
- QQ 接入适配器二选一：
  - 非官方路线：**NapCat / OneBot**（本机推荐；请使用小号，了解封号风险）
  - 官方路线：**腾讯 QQ 开放平台机器人**（AppID + AppSecret，需管理员配对）
- 可选：可用的模型 provider（通过 DSH 配置，例如 `deepseek-account` 或其他 DSH 支持的 provider/model）

## 安装与启动（快速上手）

### 方式 A：从 GitHub 克隆后安装（推荐给自托管用户）

```bash
git clone https://github.com/duan18360/dsh-qq-bridge_1.0R.git
cd dsh-qq-bridge_1.0R
npm install
npm run build          # 仅做环境检查/提示，dist/ 已随仓库提供
```

在 DSH 中安装插件：

```bash
# 在 DSH 可用的环境中，把当前目录作为 bundle 加进 web profile
dsh plugin --profile web add .
# 然后重启 dsh web
```

> 也可以把本仓库打包后通过 `dsh plugin --profile web add <包路径或包名>` 安装；具体以你所用 DSH 版本的 `dsh plugin --help` 为准。

### 方式 B：辅助向导（NapCat 或 QQ 官方机器人）

安装插件后运行：

```bash
pnpm exec dsh-qq-bridge setup
# 或者：npx --no-install dsh-qq-bridge setup
```

向导会依次帮助你：选择平台（NapCat / 官方 QQ 机器人）→ 填写管理员账号/机器人账号 → 配置 OneBot WebSocket 或官方 AppID/AppSecret → 生成 profile 配置与备份 → 引导启动 NapCat 扫码登录。

### 手动配置

1. 参考仓库根目录的 [`cordis.patch.yml`](cordis.patch.yml) 模板，在你自己的 DSH profile 配置里配置 `dsh-qq-bridge` 项；**不要直接提交真实配置**。
2. 关键配置示例（把尖括号占位符换成你自己的值）：

```yaml
- insert:
    - id: dsh-qq-bridge
      name: '@yachangchang/dsh-qq-bridge'
      config:
        enabled: true                 # 默认模板为 false，确认配置完毕再启用
        platform: napcat              # 或 official
        napcat:
          loginQq: <机器人登录QQ号>
          wsUrl: ws://127.0.0.1:3001  # 仅本机回环；跨主机必须 wss:// 且 token>=32位
          token: <OneBot访问Token>
        access:
          adminQq: <你的管理员QQ号>
          allowlist: []               # 允许私聊使用的好友 QQ（白名单）
          commandPrefix: ""           # 可选指令前缀
          mode: whitelist             # 默认白名单模式
        agent:
          preset: dsh-qq-bridge
          provider: <DSH模型provider>
          model: <模型ID>
          cwd: ./data/workspace       # 专用工作目录，不要填用户主目录
        external:
          enabled: false              # 对外交流层，默认关闭；需要时再开
          allowlist: []
          allowAllPrivate: false
          allowGroups: false
          groupAllowlist: []          # 需同时启用 external 和 allowGroups
        shell:
          enabled: false              # shell 默认关闭且仅管理员可用
```

3. 在 NapCat 中开启 OneBot 正向 WebSocket，地址默认 `127.0.0.1:3001`，设置随机 Token，与配置保持一致；用小号扫码登录。
4. 重启 `dsh web`，打开 **设置 → QQ bridge** 保存并启用；或用上面的 `setup` 向导自动写入。
5. 用管理员 QQ 给机器人小号发消息验证；再用另一个测试小号确认未被授权时被拒绝。启用 `external.enabled` 后，管理员私聊发送 `对外 帮助` 查看对外控制命令。

### 配置要点速查

| 配置项 | 默认 | 作用 |
|---|---|---|
| `enabled` | `false` | 插件总开关 |
| `platform` | `napcat` | `napcat`（OneBot 非官方）或 `official`（官方 QQ 机器人） |
| `napcat.loginQq` / `napcat.adminQq` | `0` | 机器人登录号 / 所有者 QQ 号（启用 NapCat 时必须为合法值） |
| `napcat.wsUrl` / `napcat.token` | 本机 `ws://127.0.0.1:3001` / 空 | OneBot 端点与访问 Token；启用时 Token 必填，非回环需 `wss` 且 Token≥32 字符 |
| `official.appId` / `official.appSecret` | 空 | 官方 QQ 机器人凭据 |
| `official.adminOpenId` / `official.allowlistOpenIds` | 空 / `[]` | 官方平台管理员与白名单账号 |
| `access.adminQq` / `access.allowlist` / `access.mode` | 0 / `[]` / `whitelist` | 所有者、私聊白名单、白名单模式（`open` 慎用） |
| `access.commandPrefix` | 空 | 指令前缀过滤 |
| `external.enabled` | `false` | 对外交流层总开关 |
| `external.allowlist` / `allowAllPrivate` | `[]` / `false` | 旧配置项；实际对外私聊以动态 `activeFriends` 名单为准，不能绕过 |
| `external.allowGroups` / `external.groupAllowlist` | `false` / `[]` | 对外群聊开关与群白名单（默认关闭） |
| `external.workspaceRoot` | `./data/external` | 对外独立工作区（对话/笔记/预算/日志） |
| `shell.enabled` | `false` | 可选 shell 指令（开启后仍仅管理员可用） |
| `notifications.agentReply.enabled` | NapCat 默认开启 | Agent 完成后是否私聊提醒管理员 |

更多字段（模型、超时、消息长度、回复风格技能、预算、推理档位等）见 [`dist/config.js`](dist/config.js) 的 schema 定义。

---

## 使用方法

### 所有者私聊（Agent）
- 直接发送自然语言即可对话；发送 `/help` 查看指令帮助。
- 常用指令：`/model <模型ID>` 切换模型，`/models` 查看可用模型，`/reasoningEff <档位>` 调整推理强度，`/new-session` 开新会话，`/permission [preset]` 查看或切换权限档，`/dir <目录>` 切换当前会话工作目录（均仅管理员本人可用）。
- 群聊、外部私聊与对外管线不会调用你的 Agent 工具；对外模型调用不带任何工具。

### 对外交流层（与其他人的交互）
- 默认关闭；开启 `external.enabled` 并配置好独立工作区（含 `config/external-policy.json`、`persona/` 提示文件等，详见 [`dist/external/README.md`](dist/external/README.md)）后生效。
- 管理员私聊发送 `对外 帮助` 查看命令；常用：`对外 状态`、`对外 开始 <好友QQ>`、`对外 停止 <好友QQ>`、`对外 停止全部`、`对外 拉黑列表`、`对外 解封 <好友QQ>`、`对外 推理 <档位>`、`对外 额度`、`对外 恢复` 等。
- 只有 `activeFriends` 中的好友（及显式开启的群白名单）会进入对外管线；其他会话一律拒绝；对外模型输出必须经过闸门校验后才会发送。

### 语音/贴纸/流式（可选能力）
- 回复中可使用受控的流式分段与可选语音标记（需部署者配置 TTS 资源）；贴纸需配置本地白名单目录与可选辅助脚本。
- 输出内容会先做内部回执/敏感信息/泄露标记检查；不安全的整轮内容不会发出。

### 数据位置
- 对外工作区默认 `./data/external`（运行时 `runtime/`、`memory/`、`logs/` 等）；Agent 默认工作目录 `./data/workspace`。
- 这些目录均已被 `.gitignore` 忽略，不会进入仓库；真实凭据只保存在所有者私有 DSH profile/配置文件中（`0600`）。

---

## 常见问题

- **NapCat 已启动但没反应**：检查 `wsUrl`/`token` 是否与 NapCat OneBot 正向 WebSocket 设置一致；查看 `dsh web` 日志（已脱敏）；确认 DSH 插件已启用。
- **白名单好友不能发管理指令？** 这是设计：`/model`、`/permission`、`/dir`、`/new-session`、shell 等只允许管理员本人；好友只能普通聊天。
- **群聊没反应？** 群聊默认关闭，需要 `external.enabled=true` 且 `external.allowGroups=true` 并配置 `external.groupAllowlist`；群里的审批/提问交互默认也不绑定。
- **对外层启用后没有回复？** 检查管理员是否已用 `对外 开始 <QQ>` 把对方加入动态名单、是否有黑名单/预算硬停、以及外部工作区的策略与人格文件是否齐全。

---

## 引用与署名（Attribution）

- **上游项目**：`@yachangchang/dsh-qq-bridge` 1.0.6，作者 **TomoyoNatsume**，MIT License；原始版权归原作者所有。本仓库在其基础上进行本地适配、安全加固与扩展（本地修改版本由 duan18360 维护，同样 MIT）。
- **完整许可文本**：见 [`LICENSE`](LICENSE)；上游与修改说明、第三方声明见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。
- **第三方依赖**：依赖清单与许可证（由 `package-lock.json` 生成，共 126 个包：MIT / ISC / Apache-2.0 / BSD-3-Clause）见 [`DEPENDENCY_LICENSES.md`](DEPENDENCY_LICENSES.md)。重新分发时请保留各依赖自带的 LICENSE/NOTICE。
- **提到的其他项目与商标**：DeepSeek Harness（DSH）、DeepSeek、NapCat、OneBot、腾讯 QQ / QQ 开放平台、Node.js、ws、zod 等均为各自权利人所有；本项目与腾讯、NapCat、DeepSeek 官方及上游作者之间没有隶属、合作或背书关系，仅为互操作/集成使用。上游安装脚本、截图与历史资料不随本仓库重新分发。

## 免责声明与风险告知

> 使用本项目即表示你已阅读、理解并自行承担以下风险。

1. **非官方接入方式的账号风险**：通过 NapCat、OneBot 等非腾讯官方渠道接入个人 QQ，依赖第三方客户端实现；腾讯的用户协议可能限制或禁止此类反向工程、模拟客户端或非官方接入行为。使用可能触发风控、限制登录、临时冻结或永久封号，这与代码质量无关，是平台策略与使用方式带来的风险。
2. **仅用于学习交流与自托管实验**：请勿把个人主号、常用号或承载重要社交/财产的账号作为机器人登录号；建议仅使用专门注册的小号，并自行评估、承担全部风险。
3. **优先选择官方渠道**：面向公众或生产环境部署时，优先使用腾讯 QQ 官方机器人平台（本仓库保留 `platform: official` 路径）；官方渠道的合规性与稳定性高于个人号协议接入。
4. **遵守当地法律与平台规则**：使用者应自行确保部署与使用符合所在地区法律法规（包括但不限于即时通讯、内容管理与个人信息保护相关要求，以及中国大陆对即时通讯服务的备案与内容管理要求）以及 QQ 平台规则；不得用于骚扰、欺诈、绕过风控、未授权访问或侵犯他人权益。
5. **无担保**：本项目按 MIT License “按现状（AS IS）”提供，不附带任何明示或默示担保（包括适销性、特定用途适用性、不侵权）。作者与贡献者不对账号封禁、数据丢失、服务中断、模型输出、第三方索赔或任何直接/间接损失承担责任。
6. **不要混用真实个人数据**：运行时数据（对话、记忆、名单、预算账本、日志、凭据、贴纸索引）都不应进入版本库或发布包；公开前请用密钥扫描与个人路径扫描确认干净。
7. **第三方服务与模型**：启用对外交流或 Agent 模型时，内容可能按你的配置发送给所选模型/中转服务；请自行确认其隐私政策与合规性。本项目不提供任何真实 API Key、Token 或密码。

## 部署安全责任边界

本仓库的客户端代码只约束“桥主动连接谁、带不带凭据”：默认连接 `ws://127.0.0.1:3001`，必须配置 Token，非回环端点强制 `wss://` 且 Token 至少 32 个字符。**服务端监听地址、握手策略和网络暴露面不在本仓库控制范围内**，部署时请自行完成并核对：

1. NapCat 的 OneBot WebSocket 服务、NapCat WebUI、DSH Web 管理界面和任何反向代理都应只绑定 `127.0.0.1`（或受防火墙保护的私有地址），不要把 OneBot 或 DSH 管理端口直接暴露到公网。
2. 若 OneBot/网关必须跨主机访问，只在 TLS 反向代理后暴露 `wss://`，启用强随机 Token（≥32 字符），并限制来源 IP；不要使用明文 `ws://` 跨主机传输。
3. 作为 WebSocket 服务端的一方（NapCat/网关）应拒绝带有非受信 `Origin` 头的浏览器握手，防止跨站 WebSocket 劫持；本仓库不包含该服务端实现，不能用客户端检查代替。
4. 群聊能力默认关闭；确需启用时显式打开 `external.allowGroups` 并设置 `external.groupAllowlist`。审批/提问交互即使传入群会话也默认不绑定、不向群发送。
5. 管理接口与设置页应依赖 DSH host 自身的鉴权；不要把 token、验证码、带凭据的配置或原始日志贴到公开 issue/群聊中。
6. 安全更新/问题反馈请通过本仓库 GitHub Issues，提交前请先脱敏日志与配置内容。

## 许可

MIT License，Copyright (c) 2025 TomoyoNatsume；本地修改版本（dsh-qq-bridge 1.0R）同样以 MIT License 发布。详见 [`LICENSE`](LICENSE)。
