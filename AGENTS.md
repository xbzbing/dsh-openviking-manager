# AGENTS.md

## 项目定位

`dsh-openviking-manager` 是 OpenViking 的 DSH 配置管理 UI。产品能力、安装方式和界面说明以 README.md / README.en.md 为准；本文件只记录修改本仓库必须遵守的约束。

## 关键约束

- `ovcli.conf` 是官方配置真源：读写必须与 `@openviking/dsh-memory-plugin` 的 config-schema 兼容。只写官方声明的 `plugin.dsh` 键，保留未知键与共享 `plugin` 段，不发明自有键。
- 本插件不实现记忆同步/召回，不修改 `ov.conf`，不编排 OpenViking 服务，也不修改官方插件代码；重载官方插件只通过宿主 Cordis 公开机制。
- 1.0.8+ 优先走官方公开的 `openvikingMemory` 会话策略服务：只在提供该服务的活 fiber（`state === 2`）的 `provisions` 属于已审计 official adapter 时通过可选 `inject` 接入；注册持久化 resolver，把 full/read-only/off 映射为 normal/read-only/off，**不写 setSessionPolicy 的共享 override 表**，通过再次注册同一个 resolver 触发官方重算。官方 policy 是会话级且先于 flow 执行，因此仅当 live（启动/结束）与当前 step 快照都为 off 才下发 off，都为 read-only 才下发 read-only；分歧时保持 normal，由事件感知的原契约门与工具守卫按 step 快照决定写阶段与写工具，不能用单一策略提前吞掉启动/结束或 prompt/capture。read-only 只在官方策略 gate 可用时通过 API `modes` 暴露并接受 PUT；1.0.0–1.0.7 或服务缺席时仍只暴露 full/off，持久化的只读在该运行时按 off 失败关闭生效且不改写文件。官方服务在场时准入也沿任意 `parentSession` 继承最严格模式（off > read-only > normal，含 fork），服务缺席/旧版本保持原 subagent lineage 规则且只两档。`session/disposed`/`agent/disposed` 要调用 policy bridge 的 `forget`。官方 provider fiber 正在卸载（`state === 5`）时保留父链继承与 flow wrapper 到其卸载完成；manager 重挂复用同一共享 flow policy 对象，不能把延迟释放误判为冲突所有者。
- 1.0.0–1.0.7 及通过同一契约核验的后续版本的会话适配是**内部缝隙**而非公开 API：shared-flow 只按最小契约接纳，断言官方入口 `index.mjs` 仍从 `shared/flow/index.mjs` 导入并调用 `runStage`、不直接调用 stage 或导入 stage 实现，`host.mjs` 默认导出带 `read` 函数、`shared/flow/index.mjs` 调用 `host.read(...)` 且 `read.skip` 阻止后续 stage；不读版本号、不维护补丁版本白名单、不再冻结整包架构。契约用 acorn 非执行核验。契约或 Cordis registry callback 身份失配时会话门报告不可用并拒绝 PUT（409），不落虚假状态；配置面的官方 schema 读取必须 fail-soft（读不到时用内置已知键集），不得因会话门失配让配置页整体不可用。卸载只还原自己仍持有的包装。0.5.x 的 legacy runtime 兼容已移除，不再维护其 runtime 门、fixture 或测试。见 [ADR-0001](docs/decisions/0001-openviking-memory-cost-controls.md)，隔离测试通过不等于真实 profile 已升级。
- 密钥：`root_api_key` 只用于一次性 Admin API 操作，不得写入 `ovcli.conf`、日志、错误文本、浏览器存储或测试快照；`user_key` 不得从服务端回传给浏览器，已有 key 只掩码展示，新 key 只在当前表单内等待保存。
- 路由：新增 HTTP 路由必须同源检查、`no-store`、输入验证。Host 白名单只接受回环地址、宿主 `webServer.getOrigin()` 的绑定源和 `DSH_OPENVIKING_MANAGER_ALLOWED_HOSTS` 追加项；端点源变化时不得把旧 `api_key` 转发给新源。
- 隔离以项目（peer）为单位，默认 `actor`，peer 由官方按 workspace 的 git 身份推导；不得用机器级 pin 实现隔离，目录不在 git 仓库时必须提示 peer 为空。
- 工作区层（`.openviking/config.json`、`config.local.json`、`~/.openviking/workspaces/<slot>.json`）只读展示，不写入，也不自行重写合并规则。env 层优先级最高，UI 必须标注真实来源。
- 本插件偏好写 `$DSH_HOME/plugin-data/dsh-openviking-manager/preferences.json`，不进 `ovcli.conf`。偏好文件存在但不可解析时拒绝写入，不得用空根覆盖（会丢 `sessionModes`）。`mcpTools` 四档（`all` / `no-remember` / `read-only` / `off`，默认 `no-remember`）：摘除经 agent scope 的 `tools.restrict({ deny })` 生效，把工具从模型可见列表移除而不是只拒绝调用；`no-remember` 只摘 remember 本身，`read-only` 摘本版已知写工具 remember/write/edit/forget/add_resource/add_skill/set_acl/privacy_upsert/cancel_watch/invoke_mcp_tool（服务端新增写工具需发版补齐），`off` 摘全部 `mcp__openviking__*`；`invoke_mcp_tool` 是上游 MCP 通用代理，`no-remember` 不摘它。**长期记忆不依赖 MCP**：捕获、提交、召回都是官方插件的 HTTP 调用，四档都不影响自动记忆。会话模式为 `full` / `read-only` / `off`，但 read-only 只在官方 1.0.8+ 策略服务可用时暴露与接受；显式 off/read-only 持久化，full 清除覆盖并恢复自动准入；普通会话、正式子代理与确认自动化批次都默认 full，子代理/自动化的偏好按能力提供只读或关闭，父会话 off 或 read-only 不放开子代理（旧版本只继承 off），受限默认 off 同样优先于显式 read-only（取最严格模式）。`sessionModes` 里的只读不再迁移成 full；能力缺席时按 off 失败关闭生效且不写回。来源与 step 快照是派生内存状态，切换只影响之后的 step，不回撤旧在途/排队工作；损坏模式文件不静默恢复 full。
- 关闭与只读档的边界：关闭档让官方流程在该会话的启动、prompt、捕获与压缩阶段停止读写，1.0.8+ 在 live 与 step 判定都为 off 时由官方 policy 原生短路（含工具、skills、URI guard）；live/snapshot 分歧或没有该服务的版本仍由 `read.skip` 处理，官方 policy 早于 `host.read` 短路时用 flow gate 的 `noteSkipped` 补记 profile 刷新记号。只读档在 1.0.8+ 保留 profile、自动召回与只读工具，官方原生 read-only 短路写阶段并禁用写工具（`search` 例外放行，`invoke_mcp_tool` fail-closed 禁用）；live/snapshot 分歧时由 flow gate 以 `openviking-manager-read-only` 跳过写阶段并去掉 prompt 捕获 note，管理器工具守卫按官方同样的 `readOnlyHint` 与写工具名单/名称规则拒绝写工具，不能把只读当零费用或零本地副作用。两档都不撤回已发出的在途/排队写入。MCP 四档是独立概念，不随会话模式自动改变。模式切换须先预测实际准入再核验能力，不用 reason 文案猜测身份。
- 隔离开关写 `plugin.dsh.recallPeerScope`（显式值，不靠删键回落）和可选的 `plugin.dsh.peerId`；召回调优只暴露官方声明的七个键。`scoreThreshold` 0.5、`recallQueryExpansion` off、`timeoutMs` 15000 是产品默认，只在没有任何层定义该键时写入，不改变官方默认；恢复默认时清理共享段同名残留键是唯一例外。
- 提交调优只写 `commitTokenThreshold`、`commitIdleSeconds`、`autoCommitOnCompact` 三个官方 `plugin.dsh` 键；GET 不初始化默认或重载，建议值必须显式保存，null 只删除对应 DSH 覆盖以恢复继承，保留共享段/workspace/env。manager 内部配置写入串行化并检查修订；不把它宣称为跨进程 CAS，保存与重载结果分开报告。
- 配置计划遵循官方先合并原值再解析的语义，工作区规范值与 raw 诊断分开，纳入实际宿主 input 与低优先级 `ov.conf.dsh`。初始加载态未知时必须标 unknown；重载只确认其前置计划，期间发生配置变化继续 pending，不把结束后的磁盘值当已加载。依赖安装使用 `npm ci --ignore-scripts`，固定 manifest 的 npm 版本，完整 `npm audit` 是 CI/发版门禁；根测试 SDK override 不代表消费者 profile 已修补。

## 技术约定

- Node.js ESM + TypeScript；`src/` 是运行时源码，`lib/` 是构建产物，**不入库**。
- 浏览器入口在 `src/client/index.tsx`（包导出 `./client`）；CSS 在 `src/client/styles.ts`，沿用 DSH 设计 token、原生可访问控件和响应式栅格。
- 客户端不得在运行时加载 Harness Client 包（包括 `@deepseek-ai/dsh-client-ui-primitives`）：`src/client` 只能以 `import type` 引用它们，`dsh.client.inject` 只保留激活顺序声明。下拉与分段控件由 `src/client/controls.tsx` 本地实现，只保留实际使用的菜单/分段控件表面，并沿用宿主 `--dsw-alias-*` token。
- UI 文案必须走 `src/client/i18n.ts` 的 `TranslationKey`。字典按语言拆分：`zh.ts` 是 key 唯一真源（`TranslationKey = keyof typeof zh`），`en.ts` 必须覆盖同一组 key；新增 key 先改 `zh.ts` 再补 `en.ts`。在 DSH 中跟随 `ctx.locale`。
- `npm run build` 先清空再生成 `lib/`；不要提交 `lib/` 或 `.tgz`。
- 架构决策记录在 `docs/decisions/`；实施规格统一放在 `docs/local/specs/`，不入库，不在仓库根目录另建能力规划文件。

## 分发与安装

- 安装渠道只有 npm 包和 GitHub Release 附件 tgz；**不支持 `github:` 安装**（仓库树没有 `lib/`）。README、Release 正文和 AI 回答都不得写 `github:`。
- 不添加 `prepare`、`prepublishOnly` 等安装期构建脚本：pnpm 会阻塞等待 `allowBuilds`。`scripts/assert-pack.mjs` 和 `test/unit/release-notes.test.mjs` 负责把关产物与正文格式。
- 发版只由 workflow 执行（main 改 `package.json` 或 `workflow_dispatch`）：门禁 → tag →（仅正式版）npm publish → Release 附 tgz。不要手工打 tag 或 publish。正文模板见 `.github/RELEASE_TEMPLATE.md`；正式版正文归档到 `docs/releases/v<v>.md`，预发布不归档。
- 版本号用 `npm version <v> --no-git-tag-version`；发布说明里的单测 / e2e 数字必须取当次 `npm run check` 的真实结果。

## 测试与验证

- 修改行为前先补或调整测试。UI 改动至少跑 Playwright；服务端改动至少跑单测 + E2E；不得跳过或删除测试换取绿色。
- `npm run check`（= `npm test`）是本地与 CI 等价的门禁，会先重建 `lib/`。

## Git 约定

- 每个可验证的功能切片一个原子提交。
- 不提交 `lib/`、`node_modules/`、`playwright-report/`、`test-results/`、`.tgz` 或真实密钥。
- 发版提交 `chore: release vX.Y.Z` 只含 `package.json`、`package-lock.json`（正式版另含 `docs/releases/v<v>.md`）。
- 提交前运行 `npm run check` 并检查 `git diff --check`。
