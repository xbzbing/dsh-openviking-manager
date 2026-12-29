# dsh-openviking-manager

[English](README.en.md) | 简体中文

![OpenViking 管理器](docs/assets/banner-zh.png)

`dsh-openviking-manager` 是 DSH Web UI 插件，用来管理已有 OpenViking 服务的客户端连接、用户 Key 与记忆相关设置，并提供会话级的读写/关闭开关。记忆的同步、提交和召回仍由官方 [`@openviking/dsh-memory-plugin`](https://www.npmjs.com/package/@openviking/dsh-memory-plugin) 负责；本插件只写官方声明的配置键和它自己的偏好文件。

OpenViking 是火山引擎开源、面向 AI Agent 的上下文数据库。安装与配置见官方文档：[DeepSeek Harness 记忆插件](https://docs.openviking.ai/zh/agent-integrations/17-dsh)。本地部署 OpenViking 服务可以参考 [DEPLOYMENT.md](DEPLOYMENT.md)，文中以 v0.5.10 为例，介绍用 Docker Compose 配合本地 embedding 模型完成部署。

## 版本兼容

非常高兴看到官方从 1.0.8 起通过 `openvikingMemory` 会话策略服务正式支持 `normal`（读写）、`read-only`（只读）与 `off`（关闭）三档，本插件预设的这些能力算是「转正」了。该服务可用时，本插件的会话开关同样提供这三档；在 1.0.0–1.0.7 或该服务缺席时，仍只提供读写与关闭两档。当前兼容的官方插件范围为 `>=1.0.0`，不再支持 0.5.x。

官方的会话策略会在只读、关闭模式下限制相应的 OpenViking MCP 工具，但 MCP 仍不支持 peer 级概念：`remember` 没有项目归属，写入会进入用户级空间（[#3326](https://github.com/volcengine/OpenViking/issues/3326#issuecomment-5055973994)、[#6917](https://github.com/volcengine/OpenViking/issues/6917#issuecomment-6625110128)，相关 PR [#6999](https://github.com/volcengine/OpenViking/pull/6999) 未合并即关闭）。为避免 Agent 手动调用 `remember` 时将项目记忆写入用户级空间、造成跨项目记忆混杂，本插件仍默认摘除该工具。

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

其余差异只影响本插件自身的偏好文件，不写 `ovcli.conf`：输入框胶囊默认隐藏，`preferences.json` 存在但不可解析时拒绝写入。

前三项留空即恢复官方默认；`recallPeerScope` 的开关与 peer id 见下文。

## 功能

- **连接配置**：读取、导入并原子更新 `ovcli.conf`，验证 `/health`、`/ready` 与用户身份；已有 `user_key` 只显示掩码，不回传明文。
- **配置诊断**：检查 JSON 格式与文件权限，可一键修复；读取本机 `ov.conf` 的认证模式等非敏感状态，`ovcli.conf` 始终优先。
- **账号恢复**：临时用 `root_api_key` 调用官方 Admin API 列出账号/用户、创建账号或用户、重新生成用户 Key，用完即清空，不写入任何文件。
- **会话记忆模式**：输入框左侧一个「OpenViking」胶囊，形状表示模式（实心圆=读写、空心圆=只读、灰色短横=关闭、虚线环=未知）。菜单按能力显示：官方 1.0.8+ 的 `openvikingMemory` 策略服务在场时是读写 / 只读 / 关闭三档；1.0.0–1.0.7 或服务缺席时仍是读写 / 关闭两档。普通会话、项目子代理与已确认自动化批次默认都是读写；可在「受限会话」里把子代理或自动化始终改为关闭；只有官方策略服务在场时才能改为只读。服务在场时父会话的关闭或只读都沿 `parentSession` 传给子会话（包括 fork）；旧版本只继承父会话关闭。显式关闭和只读持久保存，选择读写会清除覆盖并恢复自动规则；显式只读也不能越过父会话或受限默认的关闭（取最严格模式）。降级或策略服务缺席时，已保存的只读按失败关闭（`off`）生效且不改写文件，服务恢复后重新按只读生效；界面将保存的选择与当前生效的权限分开返回，显式选择显示的关闭会写入真正的 `off`，不再被当成同值无操作。只读的写阶段拦截由本插件的事件门独立执行，不依赖官方有效策略；另一个策略消费者把官方共享 override 设宽也不会放开写阶段或 `invoke_mcp_tool`。
- **关闭边界**：关闭档会让官方流程在该会话的启动、prompt、捕获与压缩阶段停止读取或写入记忆：1.0.8+ 在 live 与 step 判定都为关闭时交给官方 `openvikingMemory` 策略服务按 `off` 原生短路（同时屏蔽 OpenViking 工具、skills 与 URI 提示）；两者分歧或没有该服务的版本上继续由本插件的事件感知门（`read.skip`）处理。已发出的在途或排队请求不会撤回。MCP 工具另有四档，不随会话开关自动改变。
- **只读边界**：只读档在 1.0.8+ 官方策略服务在场时保留 profile、自动召回与只读 MCP 工具，同时阻止新增捕获、压缩、会话结束提交和 OpenViking MCP 写工具（`invoke_mcp_tool` 因无法静态判断读写也一并禁用）；`search` 例外放行。它不是零费用或零本地副作用：召回与读取仍可能请求服务端并更新本地 hook-state，已发出的在途或排队请求不会撤回。live 与 step 快照分歧时，本插件按 step 快照继续拦截写阶段与写工具。
- **MCP 工具四档**：全开 / 摘除 remember（默认）/ 只读 / 全关，从每个会话的模型可见工具列表移除，而不是调用后拒绝。只读档摘除本版已知写工具（remember、write、edit、forget、add_resource、add_skill、set_acl、privacy_upsert、cancel_watch、invoke_mcp_tool），服务端以后新增的写工具需发版补齐。四档都只影响模型手动调用——**长期记忆不依赖 MCP**：捕获、提交与召回都是 HTTP。
- **项目记忆隔离**：开关写 `plugin.dsh.recallPeerScope`，打开时只召回本项目；关闭写 `all`，回到官方的本项目优先、跨项目降权。peer 由官方按会话所在 workspace 的 git 身份（远端优先、无远端用仓库根）推导，同一项目跨 agent、跨机器、跨 clone/worktree 共享，不同项目互相隔离。
- **项目隔离规则**：在「Memory isolation rule」卡片选择哪些目录算同一项目，默认「仓库优先，其次目录」，也可切回官方 `git` 预设。仓库自己声明了 `peer.source` 时卡片只读并标明来源。
- **工作区状态**：只读列出每个 workspace 解析出的 peer、与哪些目录共享命名空间，以及仓库里 `.openviking/config.json`、`config.local.json`、`~/.openviking/workspaces/<slot>.json` 声明的键（优先级高于 `ovcli.conf`），并把 `recall.peer_scope: all`、`peer.id` 钉死这类会放宽隔离的项标成警告。本插件从不写这些文件。
- **召回调优**：调整官方七个召回键。被 env 或工作区覆盖的字段只读并显示警告；保存后自动重载官方插件，有未保存改动时卡片会提示这次重载会对打开会话各提交归档一次。
- **提交调优**：只编辑官方 `commitTokenThreshold`、`commitIdleSeconds`、`autoCommitOnCompact`。卡片展示解析值、官方默认与真实来源；建议值只是草稿，显式保存才落盘；留空/恢复继承只删除对应覆盖，保留共享段、工作区和环境变量。
- **调用统计**：查看[本实例的活动](#本实例调用统计)，按「今天」或「近 7 天」汇总，也可逐个会话查看。刷新报表不会请求 OpenViking。
- **项目 peer id（高级）**：写 `plugin.dsh.peerId`，仅用于 git 身份描述不了的目录。**默认留空**，此时按仓库自动推导；填写会让本机所有项目共用一个 peer，破坏按项目隔离。`ext-` 前缀被拒绝。
- **界面语言**：跟随 DSH 系统语言，支持简体中文与英文。

## 本实例调用统计

报表回答的是「这个 DSH 实例上的插件做了什么」，不是「这个 OpenViking 账号里有多少数据」。打开、刷新和翻页只读本地记录，会话标题也只查本地 DSH；没有标题就显示「未命名会话」。例如 A、B 共用一个 OpenViking 账号，只有 B 发送了消息，A 的报表不会增加消息，也不会多出 B 的会话。断开 OpenViking 仍能查看已记录的活动。

| 指标 | 数字代表什么 |
| --- | --- |
| 捕获 | 已发送与已入队分别按**消息条数**计。入队不等于送达，也不是当前队列长度。 |
| 召回 | 分别记录新召回命中、缓存复用、未命中和错误。复用不是一次新查询；命中不代表模型最终收到内容。 |
| 提交 | 只计官方插件明确报告成功的压缩或会话结束提交。服务端按 token 阈值或空闲时间自行提交，以及其他客户端的手动提交，均不在统计内。 |
| 跳过与工具拦截 | 流程跳过按阶段和已知原因记录，不当作失败；管理器实际拒绝的工具调用单独计数。仅隐藏工具、没有发生调用不计，官方在观察点之前短路的动作也不推算。 |
| 管理操作 | 会话模式变更归该会话；配置保存、官方插件重载归实例，不增加活跃会话数。保存和重载分别记结果，刷新报表不算管理操作。 |

时间范围按本机日历计算。观测完整时 `0` 表示没有记录到该动作；不支持或无法观测显示 `—`，有记录但不完整显示 `≥` 下限，不以服务端历史补数。保留最近 7 天，每天最多 200 个会话明细；超出的活动仍计入动作总数。最近记录最多 100 条，不是完整日志；同一分钟内动作、阶段、原因与会话相同的记录合并显示并累加计数。记录不含消息、召回正文、标题、密钥或原始错误文本。

默认只在内存中统计，管理器重载或 DSH 重启后重新开始。需要保留历史时，在**启动该 DSH 实例的环境**里设置 `OVM_STATS_SLOT`（例如 `web-a`），重启时沿用相同值和 `DSH_HOME`。槽名由 1–64 个英文字母、数字、短横线或下划线组成，首字符必须是字母或数字。共享 `DSH_HOME` 的不同实例应使用不同槽名；槽被占用时不会读取或覆盖另一个实例的统计。旧版 `work-proof.json` 保留原样，不导入新统计，因为不能可靠地按实例归属。

## 界面

| 在 DSH 中 | 恢复与初始化 |
| :---: | :---: |
| ![DSH 插件页中的 openviking-manager](docs/assets/screenshots/zh/01-plugin-list.png) | ![恢复或初始化访问：列出账号](docs/assets/screenshots/zh/03-recovery-accounts.png) |
| ![插件配置页：连接配置与连接验证](docs/assets/screenshots/zh/02-configuration.png) | ![恢复或初始化访问：创建用户](docs/assets/screenshots/zh/04-create-user.png) |

这些截图与页首 banner 是历史界面示意，不含本版全部卡片与模式；以文字说明和实际界面为准。英文版见 [README.en.md](README.en.md)。

## 会话适配与兼容边界

| 官方架构 | 适配方式 | 能力边界 |
| --- | --- | --- |
| shared-flow 1.0.8+（真实 1.0.8 / 1.0.12 已验证） | 官方 `openvikingMemory` 会话策略服务 + 原契约兜底 | full / read-only / off；官方原生 `read-only` 保留读取并拦截写阶段与写工具，原生 `off` 同时屏蔽工具、skills 与 URI 提示 |
| shared-flow 1.0.0–1.0.7 及后续通过同一契约核验的版本（真实 1.0.0 / 1.0.1 / 1.0.2 已验证） | 最小非执行契约 + 实例身份 | 通过核验即可用 full / off；不开放只读 |
| 其他架构或不匹配产物 | 拒绝接纳 | 显示不可用，PUT 409 且不落模式状态 |

管理器 1.0.0 起不再支持官方插件 0.5.x（包括 0.5.29–0.5.44 的 legacy runtime 门）。仍在用 0.5.x 的用户应继续使用管理器 0.9.1，或先把官方插件升级到 1.x。

1.0.8 起，官方提供正式的 `openvikingMemory` 会话策略服务；管理器只在提供该服务的活 fiber 属于已审计的官方适配器时通过可选服务注入接入，注册持久化 resolver 把 full / read-only / off 分别映射为 `normal` / `read-only` / `off`，并在 step 快照、设置保存和服务替换时通过再次注册同一 resolver 触发官方重算，不写入共享的 override 表。官方策略是会话级且先于 flow 执行：只有当实时准入（启动/结束）与当前 step 快照同为 `off` 时才下发 `off`，同为 `read-only` 时才下发 `read-only`；两者分歧时官方保持 `normal`，由事件感知的契约门和本插件的工具守卫按 step 快照决定写阶段与写工具，从而保留 live/snapshot 语义。服务在场时，管理器准入也按官方规则沿任意 `parentSession` 继承最严格模式（off > read-only > normal，包括 fork）；旧版本以及服务缺席时仍按原 subagent lineage 规则，且只暴露两档（已保存的受限只读仍保留在文件中，但按 off 失败关闭生效），契约门继续保留为兜底。旧版本或策略服务缺席时，已持久化的只读按失败关闭（off）生效，不授予写入，也不改写文件。

对于没有该服务的版本（1.0.0–1.0.7，以及没有该服务但通过同一契约核验的后续版本），会话门仍是已批准的内部兼容缝隙，不是官方公开 API。契约只核验三件事：官方入口 `index.mjs` 仍通过 `runStage` 派发事件且不绕开 skip join，`host.mjs` 的默认导出带 `read` 函数，`shared/flow/index.mjs` 调用 `host.read(...)` 且 `read.skip` 会挡住后续 stage；不读版本号、不做版本白名单。契约或 Cordis 回调身份失配时会话门报告不可用、PUT 返回 409，但配置页与 MCP 四档仍然可用；焦点返回时重新核对。

启动与结束按实时准入；prompt、捕获与压缩使用当前 step 快照，中途切换不改变已获准的 step，也不撤销旧队列。官方 flow 自己负责 profile 构建、hook-state 与失败重试，本插件只在没有 policy 服务、通过契约核验的版本上包一层 `read`。

隔离测试使用真实官方 flow/entry 与临时状态目录，1.0.0 / 1.0.1 / 1.0.2 / 1.0.8 / 1.0.12 均校验 SHA-512；测试通过不代表当前 profile 已升级。架构理由见 [ADR-0001](docs/decisions/0001-openviking-memory-cost-controls.md)。

## 安全边界

- `root_api_key` 只在浏览器表单和一次同源请求期间使用，绝不写入 `ovcli.conf`；现有 `user_key` 在服务端读取，浏览器只收到掩码。
- 管理路由只接受本服务实际响应的 Host（回环地址加绑定源），带 Origin 时要求同源，响应 `no-store`，不记录请求头。反向代理可用 `DSH_OPENVIKING_MANAGER_ALLOWED_HOSTS` 追加主机名；更改端点源会清除已存储的用户 Key，避免转发给新服务器。
- 所有配置写入同源、串行化并检查修订，只合并官方声明的键；工作区配置只读展示，不重写官方的合并规则。管理器的写队列只防止自身卡片互相覆盖，不是跨进程锁。
- 偏好保存在 `$DSH_HOME/plugin-data/dsh-openviking-manager/preferences.json`，不进 `ovcli.conf`；文件存在但不可解析时进入禁止新写入的安全态，拒绝模式修改，不静默恢复可写。
- 关闭只影响之后的 step：历史里已注入的上下文仍在，已获准的任务、共享离线队列和服务端自动提交不会被撤销。本插件不启动、停止或修改 OpenViking 服务端，也不替换官方记忆插件。
- React18/React19 验收使用真实生产 loader 与单一宿主 React，不随包携带第二份 React；隔离验收不代表真实 profile 已安装。

## 环境要求

- Node.js `>= 24.9.0`
- DSH `>= 0.2.2-rc.5`（不设上限）
- 一个可访问的 OpenViking 服务
- 官方 `@openviking/dsh-memory-plugin`：支持 1.0.0+；1.0.8+ 通过 `openvikingMemory` 策略服务接入，更早的 shared-flow 按架构契约接纳，不钉死补丁版本。隔离基线覆盖 SHA-512 校验的 `1.0.0`、`1.0.1`、`1.0.2`、`1.0.8`、`1.0.12`。0.5.x 不再支持。官方插件自身的 DSH 版本要求仍需满足。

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
  session-mode-preferences.ts 显式会话模式选择（含只读）的持久化
  preferences-file.ts   偏好文件的原子读写、权限与损坏检测
  commit-tuning*.ts     官方提交三参数、来源、保存与路由
  recall-tuning.ts      官方召回七键、产品默认与来源
  mcp-tool-policy.ts    MCP 四档的 deny 集合
  mcp-tool-restriction.ts 按会话安装/撤销工具限制
  ov-tool-guard.ts      调用级兜底与会话关闭拒绝
  openviking-gate.ts    有界官方适配、模块身份与包装健康
  openviking-flow-gate.ts shared-flow 读写门与上下文恢复
  openviking-flow-contract.ts 非执行的最小 shared-flow 契约核验
  client/               DSH Web 页面、胶囊、调优卡片、样式与 i18n
```

## 许可证

本项目独立编写的代码采用 [MIT License](LICENSE)。源派生的 OpenViking 语法模式按 Apache-2.0 保留许可，详见[第三方声明](THIRD_PARTY_NOTICES.md)。
