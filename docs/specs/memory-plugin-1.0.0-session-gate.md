# memory-plugin 1.0.0 会话门适配

## 目标与范围

已批准方案：恢复会话开关在官方插件 1.0.0 下的上下文、捕获与提交门控，保留 0.5.x 兼容；不能在门控失效时显示虚假的“已关闭”。决策记录：方案批准时的范围是只实现、测试和本地评审，不升级真实 profile、不推送、不创建 PR、不发版；实现随后经单独批准进入 PR #5，发版仍只走 workflow。

## 宿主与边界

- Node ESM + TypeScript，Host 源码在 `src/`，Client 在 `src/client/`；沿用原生按钮、设计 token 和中英文 `TranslationKey`。
- DSH 的 `session/event` 是 post-commit emit，不能靠监听器 `next()` 拦截其他订阅者。MCP 工具继续使用公开 `tools.guard()`。
- 官方 1.0.0 未提供公开会话策略 API，本次为用户批准的 **adapter-required**：只在进程内包装该包的 host `read`，不改官方文件、DSH 核心、配置合并或服务端。
- 适配受版本及消费方源码指纹约束；用 Cordis registry 的模块 callback 身份验证实际使用的包。不同副本、未知接口或包装被替换时报告不可用，不以“文件存在”冒充兼容。
- 风险：既有插件整体为 R3（含配置管理/重载）；本次新增逻辑只影响进程内策略和现有 API/UI，不增加真实 profile 生命周期操作。需要 E2 隔离真实组件测试；没有真实 profile/桌面验证，不声称 E4/桌面验收。

## 阶段策略（1.0.0 flow）

- `agent/created`、`session/dispose`：实时会话开关。
- `agent/pre-step`、`session/event`、`compaction/start`：活动 step 快照；无活动 step 时使用实时开关。
- 原始 session id 来自 `payload.session_id`，不能把 `dsh-` 前缀/文件名规范化后的 id 当成 manager 的 id。
- 在 stage 入队前同步决定是否允许；已获准的旧任务继续执行，中途开启也不追溯放行原禁用 step。
- 仅禁用属于 OpenViking 的新工作；不剥离历史、不撤销已获准任务、共享离线队列或服务端自动提交。debug 开启时官方仍可能记录 skip 日志。

旧版 runtime 保留已有 step 边界：initialize 同时是生命周期启动和 profile/recall 内部入口，因此跟随活动 step 快照（无活动 step 时回落实时值）；dispose 使用实时值。新增 initialize 门拦住正常无活动 step 的禁用恢复。不能把它直接改成实时检查而截断已获准的旧 step，也不把旧版宣称为 1.0.0 的独立 start-stage 契约。

## 上下文恢复

跳过启动或压缩时在 manager 内存记录上下文需要刷新。下一次获准的真实用户 prompt，给官方已存在的 `read.compaction` 输入一个稳定、每次失效递增的 opaque 标记，让官方 `promptSubmit` 的既有 profile-stale 分支负责构建/注入/重试。manager 不读写 hook-state，不自行获取或生成 profile，不伪造 DSH 压缩事件。

标记保持到后续 prompt，官方以 `profileCompaction` 和 `profileStale` 去重/重试；不能在 `read` 阶段假设网络或注入已经成功。首次安装适配时的存量 agent、官方 end 后再次 prompt 也必须能进入刷新路径。不重新 announce agent，不修复官方重载后缺失存量 agent end 注册的独立限制。

## 能力/API/UI

- 会话门状态是显式的 `legacy` / `flow` / `unavailable`，非布尔默认成功。
- `/session-toggle` 的 value 添加 `available: boolean` 和有界 `reason`（`plugin-unavailable` / `unsupported-version` / `fingerprint-mismatch` / `adapter-unavailable` / `module-mismatch` / `adapter-replaced`）；GET 即使不可用仍返回真实存储状态，客户端不可把它渲染成成功关闭。
- PUT 不可用返回 409、`code: "session-gate-unavailable"` 和当前 value，不修改开关；恢复可用时可重新加载。
- 客户端把能力不可用与请求失败分开：只有服务端明确的 `session-gate-unavailable`，或 2xx `ok:true` 但 `available !== true`（含未知/缺失）判为不可用；非 2xx、非 JSON、`ok !== true` 判为可重试失败——写路径显示 `toggleFailed`，读路径显示 `toggleReadFailed`，都不冒充能力不可用，也不把一次瞬时 500 折算成永久禁用，靠 focus/visibilitychange 重读恢复。按钮用 `aria-disabled` 而非 `disabled`，保持可聚焦，`aria-describedby` 指向视觉隐藏的原因文本，不用 `title`（避免与 `data-ovm-tip` 气泡叠出两个提示）；不乐观显示未经服务端确认的关闭。
- 已有路由的同源检查、输入验证、`no-store` 与密钥边界不变。

## 兼容与恢复

0.5.x 保留 runtime 门，连启动时先行调用的 initialize 也门控；完整所需方法必须存在。1.0.0 使用版本、接口、消费方指纹核对的 flow 门。卸载只恢复自己仍持有的包装，不能覆盖后来安装的其他包装；重复/多个所有者不能互相拆除。官方 reload 不要求 manager 重装适配。

失败原因必须可诊断：指纹或接口不符报 `fingerprint-mismatch`（意味着官方产物变了或本地包被改过），文件读取/导入失败报 `adapter-unavailable`（安装损坏），两者不共用一个码；不可用解析时一次性 warn 已解析的语义版本号，不输出路径或导入错误。

新增支持版本的复核清单：下载该版本发布产物，逐文件重算 `FLOW_CONTRACT` 六个 sha256（`index.mjs`、`host.mjs`、`shared/flow/{index,prompt,pointer,start}.mjs`）；确认 `host.read` 仍在 `runStage` 加锁/入队前同步调用、`read.compaction` 只参与 `profileStale`/`profileCompaction`、`OPENVIKING_PLUGIN_KIND` 与 `agent/pre-step` prepend 顺序未变；再跑 flow 与 legacy 两套真实集成用例，全部通过后才更新白名单与本清单。

依赖矩阵：官方 1.0.0 的最低 DSH peer 要求 Cordis ~4.0.4，测试基线随之固定 4.0.4。npm 的预发布 peer 范围与 DSH 不同，0.5.44 alias 不能与最低 0.1.7-rc.2 peers 共同解析，因此旧版测试读取固定 npm tarball，验证发布的 SHA-512 后在临时 HOME 运行，无安装脚本、无真实服务。不能用 --force/--legacy-peer-deps 掩盖不完整矩阵。夹具获取优先读 `OPENVIKING_LEGACY_TGZ` 指向的已校验 tarball（命中即不联网）；未设置才访问固定 registry URL，取不到时以“fixture 不可获取（非兼容性失败）”的明确错误失败，而不是让网络抖动伪装成代码问题。

## 验证与命令

- 构建：`npm run build`；单测：`node --test test/unit/*.test.mjs`；端到端：`npm run test:e2e`；门禁：`npm run check`。
- 先补失败测试，再分片实现；不能删除/skip 必须通过的官方兼容测试。
- fake host 测策略和恢复，不作为全部证据；真实官方 entry/flow 在临时 HOME、ovcli、hook-state、队列、日志与 HTTP mock 内运行，绝不接触用户服务。
- 覆盖禁用启动/恢复、两向 step 中途切换、禁用期间压缩后重开、失败重试、source kind 新旧匹配、原字段保留、两种加载顺序、官方/manager 卸载与重载、缺失/未知版本和模块副本不一致。
- 旧版与 1.0.0 都要进入自动化矩阵；接口测试验证不可用 PUT 不落状态；Playwright 覆盖按钮不可用/服务端409/会话切换与键盘/窄屏。

## 非目标

不新增调优键、不改 peer 推导、不更改服务端 idle commit 或共享离线队列、不实现记忆召回/捕获、不修改官方插件文件、不擅自扩大 DSH STORE 或桌面兼容声明。

## 依赖审计边界

本次 `npm audit` 的测试依赖树有 3 个条目（2 moderate、1 high），来自最低宿主测试基线的 `@modelcontextprotocol/client@2.0.0` HTTP/OAuth transport：GHSA-6prh-2h8m-c8cw、GHSA-6qxp-vccf-f47h。正式 manager 包不捆绑这些 devDependencies；本次真实 flow 测试关闭 MCP，旧版夹具只使用 mock client，因此未进入被通报的 HTTP/OAuth 路径。这不等于整个宿主或其他 MCP 插件无风险：运行环境使用宿主自己的 MCP client，需单独核对其版本与可达性。没有自动执行会降回 0.5.44 的 forced audit remediation，也不声称审计全绿；发版前应再次核对宿主 SDK 修复情况。

## 本地验收证据

除真实官方组件的隔离回归外，已在一次性 HOME/profile 中用官方 CLI 安装本地构建包及官方 1.0.0，核对 dump-config，启动独立 loopback 端口，按宿主 launch-token 流程换取临时 Cookie，验证会话门 GET available=true 和 PUT 的确认状态，再停止进程、卸载并复查 dump。该 E3 冒烟不涉及真实 web profile 或当前 3081，不执行真实召回/MCP/LLM，也不构成桌面或真实 profile 的 E4 验收。
