# ADR-0001：OpenViking 降本升级的契约适配与读写分离

## 状态

Accepted：架构方向与默认读写规则已确认，实现已通过统一门禁并随 v0.8.0 发布。此记录不代表当前真实 profile 已安装或验证这些能力。

## 日期

2026-12-06

## 背景

OpenViking 会话处理具有较大的累计模型消耗，需要减少不必要的捕获、提交和 Working Memory 生成，同时保留任务读取项目上下文的能力。

管理器现有会话门依赖官方插件的内部 shared-flow 缝隙，按补丁版本白名单与整文件指纹接纳会造成无关源码变化也被拒绝。与此同时，布尔全关无法表达“保留读取、禁止写入”，不能将其直接作为子代理或自动化任务的只读模式。

DSH 能提供正式 subagent 身份与部分任务来源，但没有统一的“值得保留”字段。缺元数据、标题、UUID 或 Git 目录不能替代用户的保留规则。用户明确要求主项目会话保持读写，普通项目 subagent 与已确认临时/自动化任务只读，不要求每个普通会话人工确认用途。

实施细节和测试草案属于本地规格，不入库；可长期复用的决策、理由和安全边界则通过 ADR 入库，不维护独立的根目录能力规划文件。

## 决策

### 1. 按架构契约适配，而不是维护补丁版本白名单

- 版本仅用于诊断；0.5.x legacy runtime 适配已于 2026-12-17 移除，shared-flow 候选必须通过实际消费契约核验。
- 使用经批准的小型运行时 JS 解析器 acorn 检查关键绑定、同步 read、skip 控制流与上下文刷新消费；不以关键词存在性或整文件 hash 冒充契约。
- 保留确切 registry callback 身份、包装所有权与健康检查；契约或实例失配时明确不可用，拒绝落下虚假的开关状态。
- 未知架构和未证明的调用路径拒绝接纳，不承诺所有未来版本天然兼容，不修改官方安装包或重写官方 flow。

2026-12-08 补充（历史记录，已被下一条补充取代）：官方 1.0.2 的 shared-flow 相对 1.0.1 改动了受保护语法——after-compaction 事件改由 `start.mjs` 的 `sessionCompacted` 应答（spine 不再从 `pointer.mjs` 取 `deliverPointer`）、预算包装多了每请求下限与 `read.signal`、新增 counterpart 与 strict-peer 分支——管理器的每会话开关因此整体报 `contract-mismatch`。复核确认缝隙性质仍成立（同步 read、同一 skip join、profile 构造/hook-state 持久化/失败重试仍归官方 flow、read 不确认注入、`host.read` 仍是可包装入口）后，按「已审计形状」重新接纳，而不是放宽单条断言：契约现在维护三份**完整**形状（`inline-resume`、`fact-resume`、`compacted-stage`），产物必须整体匹配其中一份，跨形状混合不再逐文件认证；模块边、导出与每条受保护语法按形状写死，1.0.2 里合法消失的 `./pointer.mjs` 边作为该形状的边记录，不是删掉检查。`host.facts` 另外拒绝 `peer` 与 `strictPeerScope`：前者会让管理器包装的 `read` 通过 `read.peer` 变成出站 actor-peer 头的输入，后者会改变召回范围，两者都不是 DSH 主机声明的事实。版本号仍不参与判定，未匹配任何形状的产物继续 `contract-mismatch` 并拒绝 PUT（409）。DSH 的事件表没有 `compacted` 阶段，`sessionCompacted` 仍被审计但不可达。


2026-12-08 补充（取代上面的三形状契约）：只读档被移除后，管理器不再为「保留读取、禁止写入」单独绑定官方的纯 profile/原生 recall，也不再需要冻结整个消费图。契约收敛为最小断言：入口 `index.mjs` 仍从 `shared/flow/index.mjs` 导入并调用 `runStage`，且不直接调用 stage 函数或导入 stage 实现；`host.mjs` 默认导出带 `read` 函数；`shared/flow/index.mjs` 调用 `host.read(...)` 且 `read.skip` 阻止后续 `sessionStart` / `promptSubmit` / `sessionCompacted` / `capture`。仍用 acorn 做非执行结构核验，仍不读版本号、不做版本白名单；`inline-resume` / `fact-resume` / `compacted-stage` 与 `openviking-read-bindings.ts`、`openviking-native-read.ts` 一并退役。契约失配时只让会话门报告不可用（`available === false`、PUT 409），配置面的官方 schema 读取与 MCP 四档继续可用：配置绑定不再要求 `plugin === resolvedOpenVikingAdapter.plugin`，官方 schema 读不到时退回内置已知键集。取舍是放弃「只读」这一用户可见档位，换取官方升级不再因无关内部语法变化打断管理器。

2026-12-17 补充：官方 1.0.8 新增公开的 `openvikingMemory` Cordis 会话策略服务（`normal` / `read-only` / `off`，沿 `parentSession` 继承，`registerPolicyResolver` 供持久化策略来源接入）。管理器以它为首选会话策略通道：通过可选 `inject` 接入，只在提供该服务的活 fiber 的 `provisions` 属于已审计 official adapter 时接纳（第三方同名服务保持原有契约路径）；注册 resolver 把 full / off 映射为 normal / off，在 step 快照、设置保存、live 启动/结束和服务替换后，通过再次注册同一个 resolver 触发官方重算并刷新 live agent 的工具限制，不改写共享 override 表。官方 policy 是会话级且在 `runStage` 前读取，无法直接表达 manager 的逐事件语义：因此仅在实时准入（启动/结束）与当前 step 快照都为 off 时返回 off，两者不一致时保持 normal，并让事件感知的契约门按事件决定（off 早于 `host.read` 时则用 `noteSkipped` 补记 flow gate 的上下文刷新记号）。官方原生 off 还会屏蔽 OpenViking MCP 工具、skills 与 URI guard，并在 pre-step 清理已注入的上下文。1.0.8 服务在场时，管理器准入也沿任意 `parentSession` 继承 off（包括 fork），与服务行为一致；1.0.0–1.0.7 及通过同一契约核验的后续版本的契约门保持兼容（legacy 承诺已被下一条补充取代）。管理器不重新开放 `read-only` 会话档。验证基线新增 SHA-512 校验的 1.0.8 真实产物，保留 1.0.0 / 1.0.1 / 1.0.2 基线。官方 provider fiber 开始卸载（`state === 5`）时，管理器保留父链继承与 flow wrapper 到该次卸载完成，manager 重挂复用同一共享 flow policy 对象；这避免 Cordis 先卸载依赖者、后执行官方结束提交时把 fork 的 off 误放行。

2026-12-18 补充（重新开放只读档，仅限官方 1.0.8+ 策略服务可用时）：官方 `openvikingMemory` 已提供公开且可用的 `read-only` 语义，管理器不再要求用户以 `off` 代替“保留读取、禁止写入”。`sessionModes` 与受限默认 `subagentMode` / `automationMode` 重新接受 `read-only`，持久化时不再迁移为 `full`；但 read-only 只在官方策略 gate 可用（1.0.8+ 策略服务由已审计活 fiber 提供且会话门可用）时通过 API `modes` 暴露并接受 PUT。1.0.0–1.0.7 或策略服务缺席时菜单仍只有 `full` / `off`，PUT 拒绝只读（409 `session-mode-unsupported`）；已保存的只读在该运行时按失败关闭 `off` 生效，不授予写入也不改写文件。显式只读不能放宽父链或受限默认的 `off`，按最严格模式解析。`session-toggle` 与 `ui-preferences` 的响应新增能力列表 `modes`；客户端据此渲染胶囊菜单与「受限会话」菜单，旧响应无 `modes` 时仍按两档处理。

官方策略映射扩展为 `full` / `read-only` / `off` → `normal` / `read-only` / `off`。只有 live 与当前 step 快照同为 `off` 才下发 `off`，同为 `read-only` 才下发 `read-only`；分歧时官方保持 `normal`，由事件感知的契约门与管理器工具守卫按 step 快照决定。只读 fallback 在启动、捕获、压缩与结束写阶段以 `openviking-manager-read-only` 跳过，但保留 `agent/pre-step` 读取并去掉 prompt 捕获 note；官方原生只读短路写阶段时由 flow gate 的 `noteSkipped` 补记压缩/结束上下文记号。管理器工具守卫按官方同一分类拒绝 OpenViking 写工具（已知名单、名称规则与 `readOnlyHint`，`search` 例外放行，`invoke_mcp_tool` 因无法静态判断读写而 fail-closed），只读工具保持可用。官方服务在场时父链继承取最严格模式（`off > read-only > normal`，包含 fork）；旧版本只继承父会话关闭。只读不是零费用或零本地副作用：profile、自动召回、本地 hook-state 与读取仍可能工作，已发出的在途/排队请求不会撤回。验证新增真实 1.0.8 Cordis 策略服务场景，覆盖只读保持召回读取、阻止捕获与提交写入、活动 step 快照在切换时保持、以及旧版本/服务缺席的 fail-closed 与两档暴露；保留 1.0.0 / 1.0.1 / 1.0.2 基线。

2026-12-19 补充（评审修复）：只读写边界不依赖官方有效策略。官方共享 override 表可能被另一个策略消费者设置成更宽的 `normal`，因此只读事件在写阶段始终由管理器的事件门跳过；不能因为管理器推断官方会是 `read-only` 就把事件交回官方 flow。`invoke_mcp_tool` 是通用上游代理，只读档始终拒绝，`readOnlyHint: true` 也不能放开。模式切换仍尊重活跃 step 快照：read-only→full 后直到 turn/end 原 step 的捕获、压缩与写工具继续被拦截，结束后才重新准入写入。`ui-preferences` 响应保留持久化的 `subagentMode` / `automationMode` 并新增当前生效的 `effective` 投影：没有策略能力时持久只读显示并按 off 生效，但仍是不同的持久选择；用户显式选择显示的 off 会真正写 off。能力在异步文件读写期间消失时，服务端在序列化前重新采样并返回最终状态；只读写入 409 会携带权威的能力与状态供客户端切换为两档。管理页在焦点、可见性和插件重载后刷新偏好，用代次阻止慢 GET 或保存结束覆盖新选择。只读档的切换、焦点刷新、重载与冲突回归均由真实官方服务和 Playwright 覆盖。

2026-12-17 补充（支持范围收敛）：管理器 1.0.0 正式版将官方插件支持下限提高到 1.0.0，移除 0.5.29–0.5.44 legacy runtime 门、runtime 方法包装、legacy fixture 与测试；仍在用 0.5.x 的用户继续使用管理器 0.9.1。DSH 兼容下限提高到 `0.2.2-rc.5`，Node.js 下限提高到 `24.9.0`，CI 矩阵改为 Node 24.x / 26.x。shared-flow 契约与 1.0.8 策略服务行为不变。

2026-12-24 补充（1.0.12 基线复核）：官方 1.0.9–1.0.12 相对 1.0.8 的改动限于 config-schema（增加其他 harness 的默认值）、recall-core（召回实现调整，1.0.12 移除已弃用的 `/api/v1/search/recall` 回退与 `peer_scope` 降级标记）、doctor-core 与 doctor skill 文档；shared-flow 入口、host、flow 与 `openvikingMemory` 策略服务契约未变，管理器运行时无需改动。验证基线在保留 1.0.0 / 1.0.1 / 1.0.2 / 1.0.8 的基础上补入 SHA-512 校验的 1.0.12 固定产物，开发依赖固定为 1.0.12；仅适用于策略服务的 flow 测试分支改按运行时是否提供 `openvikingMemory` 服务判断，不再精确匹配 1.0.8；真实 1.0.12 隔离集成覆盖策略服务、只读与关闭边界。

### 2. 分离读取与新增写入

| 对象/模式 | 默认行为 |
|---|---|
| 普通新主会话、主项目会话 | full：正常读取与写入 |
| 普通项目 subagent，包括可继续的 subagent | read-only：保留读取，禁止新增写入 |
| 已确认临时/自动化任务 | read-only：保留读取，禁止新增写入 |
| 用户手动全关 | off：读取、注入与新增写入均关闭 |

2026-12-07 补充：子代理与自动化任务这两行的 read-only 现在是本插件偏好（`preferences.json` 的 `subagentMode` / `automationMode`，取值 `full` / `read-only` / `off`），管理页「受限会话」卡片可改；默认值不变。父会话关闭仍强制子代理关闭，该安全规则不随偏好放开。


2026-12-08 补充（取代上表的只读两行）：会话模式只剩 `full` / `off`。普通会话、正式子代理与已确认自动化批次都默认 `full`，子代理/自动化的偏好（`subagentMode` / `automationMode`）仍可改成 `off`，默认值不再收紧；父会话 `off` 仍强制子代理 `off`，显式 `full` 只能恢复自动准入，不能越过父会话限制。`preferences.json` 的 `sessionModes` 里历史 `read-only` 在同步读入时迁移为 `full`，并在下一次整文件写入（会话模式保存或 UI 偏好保存）时写回；迁移幂等，不丢其它条目、不覆盖已有合法 `off` / `full`。原生只读读取、`ov-read-tool-policy` 的会话只读参数契约与 `openviking-native-read.ts` 已随该档位删除；官方 flow 的 profile 构建、hook-state 与失败重试仍由官方负责，管理器只包 `read`。

只读保留原生召回、记忆与 WM 读取，阻止新增客户端捕获、会话创建/配置、提交、显式 WM 生成及 OV MCP 写工具。只读不是零费用或零内部副作用；读取、压缩、审计与本地状态仍可能工作。管理器不修改服务器，不能从客户端 helper 名称或 AST 推导服务端读取实现不产生任何内部 WM/查询扩展/缓存副作用。

正式 subagent 身份可以应用用户已确认的只读规则，不因主会话可写而放开子代理写入；不能仅由 parentSession 推断身份，也不能把 fork seed 的祖先 descriptor 当作子会话身份。

会话选择与当前任务批次来源分开处理。项目内调度任务不永久关闭整个项目；插入只记录来源，不改当前活动 snapshot。已有在途、排队工作不追溯撤回，历史数据不删除。

实现中的独立评审与真实入口测试否定了“跳过 startup 后等普通 prompt 刷新”的读取方案：官方普通查询过滤 agent-message/schedule。用户随后明确批准扩展只读适配边界，绑定实际官方实例和 Cordis fiber 配置输入，调用官方纯 profile 与原生 recall 读取路径，保持原消息 source，不改官方缓存或文件。分支复审又证明 mixed prompt 的结果无法可靠确认 profile 成功，因而收敛为契约核验过的纯 profileBlock 与 recallDetailsForPrompt，只有确切成功且实际交付才确认 profile；不解析不可信上下文来猜测成功。独立只读快照关闭 capture/replay，压缩后空批次也恢复 profile。禁止通过放开共享队列重放或伪造人工来源规避该回归。配置快照不等于官方 private cache，身份、取消、cwd 恢复与重载边界必须有真实验收。

### 3. 只编辑官方提交参数

新增卡片仅负责 commitTokenThreshold、commitIdleSeconds、autoCommitOnCompact。官方 schema 是真源，显示真实层级和覆盖来源。

建议值通过用户显式操作应用；GET 不写新默认，不重载。恢复继承只移除该卡片负责的 DSH 键，不清共享、workspace 或 env。配置修改需要定向 merge、输入验证、manager 内部串行化和修订冲突检测，保存与重载结果分别报告；原子 rename 不等于跨进程 CAS。

复审要求计划使用官方 raw 合并与规范化语义，并绑定真实宿主 input、legacy、凭据及工作区来源；不能把合法字符串覆盖当作缺失或以默认建议覆盖显式来源。加载态初始 unknown，公共重载只确认派发前的计划和协作修改修订；采样超时尚未派发则不再迟到启动，已派发工作不追撤。保存成功后视图因实例重载失效，必须单独报告已保存/未确认而不重复提交。

### 4. 按可验证模块交付

| 模块 ID | 职责 | 依赖 |
|---|---|---|
| flow-compat | shared-flow 契约、实例身份与包装健康 | 无 |
| session-admission | 会话选择、任务批次来源与 full/off（2026-12-08 起） | flow-compat |
| commit-tuning | 官方三参数、来源展示、显式保存与一次重载 | 无 |

建设顺序为 flow-compat → session-admission，commit-tuning 可独立推进，最后统一门禁与独立评审。实施规格的位置仅为本地索引，不作为克隆后必须存在的运行依赖：

```text
flow-compat       docs/local/specs/memory-plugin-1.0.0-session-gate.md 的升级规格
session-admission docs/local/specs/session-admission.md
commit-tuning     docs/local/specs/commit-tuning.md
```

## 考虑过的替代方案

- 逐个补丁版本放行、冻结整文件指纹：容易误拒绝无关变动，不能作为长期兼容策略。
- 只检查方法名或关键词：不能证明真实控制流和绑定，拒绝采用。
- 所有未分类会话默认全关：会影响普通项目使用，不符合已确认的默认规则。
- 保留只读档：它需要管理器直接调用官方内部的 profile/原生 recall 并绑定实际 fiber 配置，是耦合最深、最容易被官方升级打断的一档；改为默认 full、允许用户显式关闭，同时放弃「读多写少」的中间态。
- 先等待上游公开会话准入 API：长期更优，但当前不存在，不能将其当成本轮已可用能力；若内部契约不足以可靠实现，必须报告缺口而非降低验收。

## 后果与验收边界

- 引入受控的解析器依赖和内部契约维护成本，新增依赖需核验许可、包体及安全；不因避免依赖而使用脆弱匹配。
- 契约是保守接纳而非通用 JS 等价证明。复审证明仅靠 calls/receiver/转换表不能证明隐式执行与数据来源，因而将小型 pre-skip helper 收敛为完整关键语法和绑定，退役无生产消费者的中间效果引擎。无关未执行 helper 的局部遮蔽与旧范围外 `0.5.x` 的提前拒绝曾通过回归修复；相关 legacy 分支已按 2026-12-17 补充移除。未知关键执行路径仍须显示不可用，不冒充安全兼容。
- 0.5.x legacy runtime 的旧约束（已于 2026-12-17 移除）曾规定读取与初始化混有写入/重放，只有 full 与 off 两档；该分支不再维护。
- 会话门全开与全关必须由真实官方组件隔离测试证明，包含首条捕获、启动重放、上下文刷新、step/turn 切换、MCP 参数及同 cwd 的父子隔离。
- 先补失败测试，再实现薄切片；完整门禁、产物核验和独立评审通过后才交付升级包，不通过删除或跳过测试降低标准。
- 个人精选片段不在本轮范围。不修改服务器或数据，不自动安装真实 profile，不推送或发布；这些操作需要各自明确授权。
- ADR 记录已确认决策，不等于代码或真实运行态已经升级；现行实现的限制仍须准确展示。
- 最小契约是整体而非逐文件的：重新审计要覆盖入口 `index.mjs` 经 `runStage` 派发且不绕开 skip join、`host.mjs` 的默认导出 `read` 与 flow 的 `host.read` / `read.skip` 守卫；已发布 tarball 各自钉死 SHA-512，删掉 `read`、把 `host.read` 换成别的对象、把 `read.skip` 变成死读取、反转或绕过 skip 守卫、让入口直接调用 stage 都由 `openviking-flow-contract` / `openviking-flow-architectures` 固定为不可用；真实官方 flow 集成同时覆盖 1.0.0 / 1.0.1 / 1.0.2 / 1.0.8。
