# OpenViking 管理器

OpenViking 管理器是 [OpenViking](https://docs.openviking.ai/zh/agent-integrations/17-dsh) 的 DSH 配置界面，用来管理本机的客户端连接、用户 Key 和记忆相关设置。记忆的同步、提交和召回仍由官方插件 [`@openviking/dsh-memory-plugin`](https://www.npmjs.com/package/@openviking/dsh-memory-plugin) 负责。

## 功能

- **连接配置**：读取、导入并更新 `~/.openviking/ovcli.conf`，验证服务连通性与用户身份。已有 `user_key` 只显示掩码。
- **配置诊断**：检查 `ovcli.conf` 的格式和文件权限，可一键修复权限；读取本机 `ov.conf` 的认证模式等非敏感状态。
- **账号恢复与初始化**：临时输入 root key 调用官方 Admin API，列出账号和用户、创建账号或用户、重新生成用户 Key。root key 不会写入任何文件。
- **会话记忆模式**：胶囊可选正常读写、只读或全关，当前模式用指示形状表示（实心圆=读写、圆环=只读、灰色短横=关闭、虚线圆环=未知），不在胶囊上写模式文字；显式只读/全关选择重启后恢复。主会话默认读写，项目子代理和确认自动化批次默认只读；只读保留官方上下文读取，不新增捕获或提交。只读需已核验的 shared-flow，旧 runtime 不宣称可用。胶囊默认隐藏，在配置页「输入框胶囊」卡片中打开。
- **MCP 工具四档**：全开 / 摘除 remember（默认）/ 只读 / 全关。摘除 remember 只移除该工具本身，因为它没有 peer 参数，会把内容写进用户级空间造成跨项目混淆；只读档再摘除本版已知写工具：remember、write、edit、forget、add_resource、add_skill、set_acl、privacy_upsert、cancel_watch、invoke_mcp_tool——服务端以后新增的写工具需要发版补齐；全关摘除全部 OpenViking MCP 工具。四档只影响模型手动调用——长期记忆不依赖 MCP，自动捕获、提交与召回照常按会话的项目 peer 工作。
- **项目记忆隔离**：默认只召回当前项目的记忆。项目按 git 仓库区分，同一项目跨 agent、跨机器共享记忆，不同项目互相隔离。
- **项目面板**：查看某个目录对应的项目 peer、召回范围的生效值与来源，以及仓库内工作区配置带来的隔离风险。
- **召回调优**：调整召回分数阈值、注入条数、查询扩写、排除目录、事件衰减保护和超时时间。保存后自动重载官方插件；有未保存改动时卡片会提示重载会对所有打开的会话各提交归档一次，保存成功后提示消失。
- **提交调优**：调整官方 token 阈值、空闲提交秒数和压缩时提交开关。建议值只填草稿，显式保存才生效；恢复继承保留共享和工作区设置，保存与重载分别报告。有未保存改动时卡片同样提示保存会重载官方插件并对打开的会话各提交一次，保存成功后提示消失。
- **界面语言**：跟随 DSH 语言设置，支持简体中文和英文。

## 仓库

源码、安装方式和完整说明见 GitHub：<https://github.com/xbzbing/dsh-openviking-manager>
