# dsh-openviking-manager

[English](README.en.md) | 简体中文

![OpenViking 管理器](docs/assets/banner-zh.png)

`dsh-openviking-manager` 是 DSH Web UI 插件，用来管理已有 OpenViking 服务的客户端连接、用户 Key 与记忆相关设置，并提供会话级的读写/只读/关闭开关。记忆的同步、提交和召回仍由官方 [`@openviking/dsh-memory-plugin`](https://www.npmjs.com/package/@openviking/dsh-memory-plugin) 负责；本插件只写官方声明的配置键和它自己的偏好文件。

OpenViking 是火山引擎开源、面向 AI Agent 的上下文数据库。安装与配置见官方文档：[DeepSeek Harness 记忆插件](https://docs.openviking.ai/zh/agent-integrations/17-dsh)。

## 安装

```bash
# 官方记忆插件
dsh plugin --profile web add @openviking/dsh-memory-plugin@latest
# 本管理器
dsh plugin --profile web add dsh-openviking-manager@latest
```

`add` 只用于首次安装。已安装的包请在 DSH 插件页选择「更新」，或先移除再安装目标版本；对已安装包重复 `add` 会返回 `already-installed`，不会更新，重启也不能把它变成升级。是否生效以返回的 `application` 和 `nextStep` 为准：`applied` 可直接验证，只有明确要求重启时才重启。

也可以安装 GitHub Release 附件（预发布只发这里，不发 npm）：

```bash
dsh plugin --profile web add https://github.com/xbzbing/dsh-openviking-manager/releases/download/<TAG>/dsh-openviking-manager-<VERSION>.tgz
```

只支持 npm 包与 Release 附件；仓库不含 `lib/`，装 Git 源码树无法加载。

## 与官方插件的默认差异

本插件会在**首次打开配置页**时，把一个官方键写进 `plugin.dsh`，或在保存时按你的选择应用；官方 config-schema 里的默认值本身不会被改写。任何一层（环境变量、工作区、共享段）已经定义该键时不覆盖，并在页面上标出来源。

| 设置 | 官方默认 | 本插件默认 | 为什么不一样 |
| --- | --- | --- | --- |
| `scoreThreshold` 召回分数阈值 | 0.35 | **0.5** | 过滤掉弱相关记忆，减少注入噪声 |
| `recallQueryExpansion` 查询扩写 | `auto` | **`off`** | 不让服务端把一次提问扩成多次检索，控制召回成本 |
| `timeoutMs` 请求超时 | 10000 ms | **15000 ms** | 后端偶发慢响应时不至于整回合失败 |
| `recallPeerScope` 召回范围 | `all`（本项目优先、跨项目降权） | **`actor`**（只召回本项目） | 默认按项目隔离，避免跨项目记忆串味 |
| MCP 工具 | 全部可用（含 `remember`） | **摘除 `remember`** | 它没有 peer 参数，会把内容写进用户级空间 |
| 子代理 / 自动化批次准入 | 与主会话相同（可读写） | **只读** | 后台批量会话容易放大写入与提交成本 |

其余差异只影响本插件自身的偏好文件，不写 `ovcli.conf`：输入框胶囊默认隐藏，`preferences.json` 存在但不可解析时拒绝写入。

前三项留空即恢复官方默认；`recallPeerScope` 的开关与 peer id 见下文。

## 功能

- **连接配置**：读取、导入并原子更新 `ovcli.conf`，验证 `/health`、`/ready` 与用户身份；已有 `user_key` 只显示掩码，不回传明文。
- **配置诊断**：检查 JSON 格式与文件权限，可一键修复；读取本机 `ov.conf` 的认证模式等非敏感状态，`ovcli.conf` 始终优先。
- **账号恢复**：临时用 `root_api_key` 调用官方 Admin API 列出账号/用户、创建账号或用户、重新生成用户 Key，用完即清空，不写入任何文件。
- **会话记忆模式**：输入框左侧一个「OpenViking」胶囊，形状表示模式（实心圆=读写、圆环=只读、灰色短横=关闭、虚线环=未知），点开是三选一菜单。主会话默认读写，项目子代理与已确认自动化批次默认只读，可在「受限会话」里分别改为关闭或读写；父会话关闭时子代理一并关闭。显式只读/关闭持久保存，选择读写是恢复自动规则。
- **只读边界**：只读保留官方 profile、原生召回和已有记忆/Working Memory 读取，禁止新增客户端捕获、提交、会话创建配置和 MCP 写入。它不是零费用、零日志，也不撤销已发出的在途或排队写入。
- **MCP 工具四档**：全开 / 摘除 remember（默认）/ 只读 / 全关，从每个会话的模型可见工具列表移除，而不是调用后拒绝。只读档摘除本版已知写工具（remember、write、edit、forget、add_resource、add_skill、set_acl、privacy_upsert、cancel_watch、invoke_mcp_tool），服务端以后新增的写工具需发版补齐。四档都只影响模型手动调用——**长期记忆不依赖 MCP**：捕获、提交与召回都是 HTTP。
- **项目记忆隔离**：开关写 `plugin.dsh.recallPeerScope`，打开时只召回本项目；关闭写 `all`，回到官方的本项目优先、跨项目降权。peer 由官方按会话所在 workspace 的 git 身份（远端优先、无远端用仓库根）推导，同一项目跨 agent、跨机器、跨 clone/worktree 共享，不同项目互相隔离。
- **项目隔离规则**：在「Memory isolation rule」卡片选择哪些目录算同一项目，默认「仓库优先，其次目录」，也可切回官方 `git` 预设。仓库自己声明了 `peer.source` 时卡片只读并标明来源。
- **工作区状态**：只读列出每个 workspace 解析出的 peer、与哪些目录共享命名空间，以及仓库里 `.openviking/config.json`、`config.local.json`、`~/.openviking/workspaces/<slot>.json` 声明的键（优先级高于 `ovcli.conf`），并把 `recall.peer_scope: all`、`peer.id` 钉死这类会放宽隔离的项标成警告。本插件从不写这些文件。
- **召回调优**：调整官方七个召回键。被 env 或工作区覆盖的字段只读并显示警告；保存后自动重载官方插件，有未保存改动时卡片会提示这次重载会对打开会话各提交归档一次。
- **提交调优**：只编辑官方 `commitTokenThreshold`、`commitIdleSeconds`、`autoCommitOnCompact`。卡片展示解析值、官方默认与真实来源；建议值只是草稿，显式保存才落盘；留空/恢复继承只删除对应覆盖，保留共享段、工作区和环境变量。
- **项目 peer id（高级）**：写 `plugin.dsh.peerId`，仅用于 git 身份描述不了的目录。**默认留空**，此时按仓库自动推导；填写会让本机所有项目共用一个 peer，破坏按项目隔离。`ext-` 前缀被拒绝。
- **界面语言**：跟随 DSH 系统语言，支持简体中文与英文。

## 界面

| 在 DSH 中 | 恢复与初始化 |
| :---: | :---: |
| ![DSH 插件页中的 openviking-manager](docs/assets/screenshots/zh/01-plugin-list.png) | ![恢复或初始化访问：列出账号](docs/assets/screenshots/zh/03-recovery-accounts.png) |
| ![插件配置页：连接配置与连接验证](docs/assets/screenshots/zh/02-configuration.png) | ![恢复或初始化访问：创建用户](docs/assets/screenshots/zh/04-create-user.png) |

这些截图与页首 banner 是历史界面示意，不含本版全部卡片与模式；以文字说明和实际界面为准。英文版见 [README.en.md](README.en.md)。

## 会话适配与兼容边界

| 官方架构 | 适配方式 | 能力边界 |
| --- | --- | --- |
| shared-flow（真实 1.0.0 / 1.0.1 / 1.0.2 已验证） | 非执行 AST 契约 + 实例身份 + 包装健康 | 通过核验即可用 full / read-only / off |
| 旧 runtime 0.5.29–0.5.44 | 完整 runtime 接口门 | full 正常、off 全关；只读不可用，不宣称保留读取 |
| 其他架构或不匹配产物 | 拒绝接纳 | 显示不可用，PUT 409 且不落模式状态 |

会话门是已批准的内部兼容缝隙，不是官方公开 API；契约、Cordis 回调身份或包装健康任一失配即拒绝修改，焦点返回时重新核对。旧 runtime 的初始化与读取混有会话创建和队列重放，拆不出安全的只读路径，需要只读请使用通过核验的 shared-flow。

启动与结束按实时准入；prompt、捕获与压缩使用当前 step 快照，中途切换不改变已获准的 step，也不撤销旧队列。只读绑定实际官方 fiber 配置并调用同一实例的纯 profile/原生召回，保留真实消息来源，不重放共享队列；原生读取自身仍可能更新 debug/hook-state。契约保守地核验关键函数语法与控制流，不是通用 JS 解释器，不承诺所有未来版本兼容。

隔离测试使用真实官方 flow/entry 与临时状态目录，1.0.0 / 1.0.1 / 1.0.2 与 legacy tarball 均校验 SHA-512；测试通过不代表当前 profile 已升级。架构理由见 [ADR-0001](docs/decisions/0001-openviking-memory-cost-controls.md)。

## 安全边界

- `root_api_key` 只在浏览器表单和一次同源请求期间使用，绝不写入 `ovcli.conf`；现有 `user_key` 在服务端读取，浏览器只收到掩码。
- 管理路由只接受本服务实际响应的 Host（回环地址加绑定源），带 Origin 时要求同源，响应 `no-store`，不记录请求头。反向代理可用 `DSH_OPENVIKING_MANAGER_ALLOWED_HOSTS` 追加主机名；更改端点源会清除已存储的用户 Key，避免转发给新服务器。
- 所有配置写入同源、串行化并检查修订，只合并官方声明的键；工作区配置只读展示，不重写官方的合并规则。管理器的写队列只防止自身卡片互相覆盖，不是跨进程锁。
- 偏好保存在 `$DSH_HOME/plugin-data/dsh-openviking-manager/preferences.json`，不进 `ovcli.conf`；文件存在但不可解析时进入禁止新写入的安全态，拒绝模式修改，不静默恢复可写。
- 关闭只影响之后的 step：历史里已注入的上下文仍在，已获准的任务、共享离线队列和服务端自动提交不会被撤销。本插件不启动、停止或修改 OpenViking 服务端，也不替换官方记忆插件。
- React18/React19 验收使用真实生产 loader 与单一宿主 React，不随包携带第二份 React；隔离验收不代表真实 profile 已安装。

## 环境要求

- Node.js `>= 22`
- DSH `>= 0.1.6-alpha.2 < 0.3.0-0`
- 一个可访问的 OpenViking 服务
- 官方 `@openviking/dsh-memory-plugin`：shared-flow 按架构契约选择，不钉死补丁版本；隔离基线覆盖 SHA-512 校验的 `1.0.0`、`1.0.1`、`1.0.2` 与旧 runtime `0.5.44`。官方插件自身的 DSH 版本要求仍需满足。

## 开发

```bash
npm ci
npm run build       # 生成 lib/，不会生成 .tgz
npm test            # 单元测试 + Playwright E2E
```

`lib/` 不入库：发版 workflow 在门禁通过后 `npm pack` 生成附件并发布到 npm。`npm run build` 先清空再编译，不会留下过期产物；`lib/standalone.js` 仅供 Playwright 使用，不随包发布。发布流程与正文格式见 `.github/RELEASE_TEMPLATE.md`，不要手工打 tag 或 publish。

## 测试

```bash
npm run test:unit
npm run test:e2e
```

E2E 覆盖真实配置文件读写、非法 endpoint 保护、user key 验证、临时 root key 的账号/用户流程、会话模式与调优卡片的交互与并发时序。`npm run check` 是本地与 CI 等价的门禁。

## 项目结构

```text
src/
  ovcli-config.ts       ovcli.conf 读取、校验、原子写入与权限修复
  openviking-paths.ts   跟随官方插件解析 ovcli.conf / ov.conf 路径
  local-discovery.ts    ov.conf 非敏感发现
  openviking-client.ts  数据面连通性与身份验证
  openviking-admin.ts   官方 Admin API 适配
  manager-api.ts        同源 HTTP 路由（偏好、会话模式、调优、诊断）
  session-admission*.ts 模式准入、正式身份与任务批次快照
  session-mode-preferences.ts 显式只读/关闭选择的持久化
  preferences-file.ts   偏好文件的原子读写、权限与损坏检测
  commit-tuning*.ts     官方提交三参数、来源、保存与路由
  recall-tuning.ts      官方召回七键、产品默认与来源
  mcp-tool-policy.ts    MCP 四档的 deny 集合
  mcp-tool-restriction.ts 按会话安装/撤销工具限制
  ov-tool-guard.ts      调用级兜底与会话关闭拒绝
  openviking-gate.ts    有界官方适配、模块身份与包装健康
  openviking-flow-gate.ts shared-flow 读写门与上下文恢复
  openviking-*-contract.ts 非执行 AST 消费契约核验
  openviking-native-read.ts 官方只读读取与配置生命周期
  client/               DSH Web 页面、胶囊、调优卡片、样式与 i18n
```

## 许可证

本项目独立编写的代码采用 [MIT License](LICENSE)。源派生的 OpenViking 语法模式按 Apache-2.0 保留许可，详见[第三方声明](THIRD_PARTY_NOTICES.md)。
