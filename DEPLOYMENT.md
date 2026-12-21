# OpenViking 本地部署文档（v0.5.10 + 本地 embedding）

- 适用版本：OpenViking **v0.5.10**
- 部署方式：Docker Compose，单机
- Embedding：本地 Ollama 提供，模型 `qllama/bge-large-zh-v1.5:q4_k_m`（1024 维）
- 整理日期：2026-12-21

本文以一次全新部署为例，从空机器开始，直到通过健康检查和功能验证。文中尖括号内容（如 `<root-api-key>`）都需要替换成自己的值。

## 一、方案概述

### 1.1 部署形态

整套服务由两个容器组成，对外只发布一个端口。

| 容器 | 职责 | 对外端口 |
|-|-|-|
| `ollama` | 提供 embedding 模型，走 OpenAI 兼容接口 | 无，只在编排网络内可达 |
| `openviking` | OpenViking 服务端、Web Studio 与 VikingBot | `8008`（可改） |

OpenViking 需要两类模型：

- **Embedding**：把文本转成向量。本文由本地 Ollama 提供，不依赖外部服务。
- **VLM（对话/视觉模型）**：用于生成摘要、抽取长期记忆和驱动 VikingBot，通过 OpenAI 兼容网关接入。本文以 `DeepSeek-V4.1-Flash` 作为模型名示例。

### 1.2 本地 embedding 的三种做法

| 做法 | `embedding.dense.provider` | 需要准备 | 说明 |
|-|-|-|-|
| Ollama 容器（本文采用） | `ollama` | 另起一个 Ollama 容器 | 官方镜像无需改造，模型可以单独更新 |
| OpenViking 内置 GGUF 模型 | `local` | `openviking[local-embed]`（即 `llama-cpp-python`） | 官方镜像没有安装这个依赖，需要自建派生镜像 |
| 其他 OpenAI 兼容推理服务 | `openai` | vLLM、llama.cpp server 等 | 把 `api_base` 指向该服务 |

后两种做法本文没有实测。内置 `local` 模式默认使用 `bge-small-zh-v1.5-f16`（512 维），首次使用时把模型下载到 `~/.cache/openviking/models`。官方镜像的用户目录是 `/app`，这个路径不在 `/app/.openviking` 持久卷内，需要另外挂载，或者用 `embedding.dense.cache_dir`、`embedding.dense.model_path` 指定已有模型文件。

## 二、环境准备

### 2.1 环境要求

| 项目 | 要求 | 说明 |
|-|-|-|
| 操作系统 | Linux x86_64 | 示例为 Ubuntu 24.04 |
| 容器工具 | Docker 与 Docker Compose v2 及以上 | 文中的 `deploy.resources.limits` 由 Compose v2 应用到容器 |
| 计算资源 | 建议 4 vCPU、16 GB 内存 | 实测稳态占用：OpenViking 约 0.85 GB，Ollama（模型常驻）约 0.3 GB |
| 磁盘 | 镜像、模型（约 0.2 GB）和数据目录 | 数据随使用增长，按量预留 |
| 端口 | 对外一个端口，示例为 `8008` | 宿主机上不能已被占用 |
| 模型凭据 | VLM 网关地址与 API Key | 见 1.1 |

### 2.2 目录规划

| 用途 | 宿主机路径 | 容器内路径 |
|-|-|-|
| 编排文件 | `/home/work/init/docker-compose/` | — |
| OpenViking 配置与数据 | `/home/work/data/.openviking` | `/app/.openviking` |
| Ollama 数据 | `/home/work/data/ollama/data` | `/root/.ollama` |
| Ollama 模型 | `/home/work/data/ollama/models` | `/models` |
| 备份 | `/home/work/data/openviking-backups` | — |

路径可以按机器调整。挂载路径一律写绝对路径，不要写 `~`：换一个用户执行 `docker compose`（例如加 `sudo`）时，`~` 会解析到另一个家目录，容器会挂到空目录。

## 三、部署步骤

### 3.1 创建目录

以下命令用运行 Docker 的普通用户执行。

```bash
mkdir -p /home/work/init/docker-compose \
  /home/work/data/.openviking \
  /home/work/data/ollama/data \
  /home/work/data/ollama/models \
  /home/work/data/openviking-backups
```

### 3.2 编写编排文件

创建 `/home/work/init/docker-compose/docker-compose.ovk.yml`：

```yaml
services:
  ollama:
    image: ollama/ollama
    container_name: ollama
    volumes:
      - /home/work/data/ollama/data:/root/.ollama
      - /home/work/data/ollama/models:/models
    restart: unless-stopped
    environment:
      OLLAMA_HOST: 0.0.0.0        # 监听容器网卡，供 openviking 容器访问
      HF_ENDPOINT: https://hf-mirror.com   # 访问 Hugging Face 时使用的镜像站
      OLLAMA_NUM_THREADS: "4"     # 与 CPU 核数保持一致
      OLLAMA_KEEP_ALIVE: "-1"     # 模型常驻内存，避免首次请求等待加载
    deploy:
      resources:
        limits:
          cpus: "3.5"
          memory: 6G
        reservations:
          cpus: "1"
          memory: 512M
    healthcheck:
      # 镜像内没有 curl/wget，用自带的 CLI 探测
      test: ["CMD", "ollama", "list"]
      interval: 10s
      timeout: 10s
      retries: 5

  openviking:
    image: openviking-cn-beijing.cr.volces.com/volcengine/openviking:v0.5.10
    container_name: openviking
    ports:
      - "8008:8008"
    volumes:
      - /home/work/data/.openviking:/app/.openviking
    restart: unless-stopped
    command: [
      "openviking-server",
      "--config", "/app/.openviking/ov.conf",
      "--host", "0.0.0.0",
      "--port", "8008"
    ]
    deploy:
      resources:
        limits:
          cpus: "2"
          memory: 2G
        reservations:
          cpus: "0.5"
          memory: 256M
    healthcheck:
      test: ["CMD", "curl", "-fs", "http://127.0.0.1:8008/health"]
      interval: 10s
      timeout: 5s
      retries: 3
    depends_on:
      - ollama
```

几个要点：

- **镜像**：OpenViking 官方镜像为 `ghcr.io/volcengine/openviking:<版本>`，国内可以使用 `openviking-cn-beijing.cr.volces.com/volcengine/openviking:<版本>`。版本号写具体的值，不使用 `latest`。
- **端口**：`"8008:8008"` 会发布到宿主机的所有网卡。只在本机使用时，改成 `"127.0.0.1:8008:8008"`。
- **Ollama 不发布端口**：OpenViking 通过编排网络里的服务名 `ollama` 访问它。
- **`command` 的作用**：镜像的入口是 `openviking-entrypoint`。指定了 `command` 之后，入口脚本会直接执行这条命令，不再补任何参数，所以监听地址、端口和 VikingBot 开关都要写在这里。
- **健康检查**：镜像自带的健康检查从环境变量或 `ov.conf` 里读取端口，默认探测 1933。这里的端口由 `command` 指定，所以改为直接探测 `8008`。

不写 `command` 时，入口脚本会自行启动服务端：监听 `0.0.0.0`，端口取环境变量 `OPENVIKING_SERVER_PORT` 或 `ov.conf` 的 `server.port`（默认 1933），并默认启用 VikingBot，设置 `OPENVIKING_WITH_BOT=0` 可以关闭。

### 3.3 启动 Ollama 并拉取模型

```bash
cd /home/work/init/docker-compose
docker compose -f docker-compose.ovk.yml up -d ollama
docker compose -f docker-compose.ovk.yml ps ollama

docker exec ollama ollama pull qllama/bge-large-zh-v1.5:q4_k_m
docker exec ollama ollama list
# qllama/bge-large-zh-v1.5:q4_k_m   ...   207 MB

docker exec ollama ollama show qllama/bge-large-zh-v1.5:q4_k_m
```

`ps` 的状态应为 `Up (healthy)`。`ollama show` 的输出里应包含：

```
architecture        bert
parameters          324.47M
context length      512
embedding length    1024
quantization        Q4_K_M
```

`embedding length` 就是向量维度，`ov.conf` 里的 `dimension` 必须与它一致。

### 3.4 生成 root key

```bash
python3 -c 'import secrets; print("ovrk_" + secrets.token_hex(32))'
```

生成的值填入 `ov.conf` 的 `server.root_api_key`。root key 只用于管理操作，不能访问业务数据。

### 3.5 编写服务端配置

创建 `/home/work/data/.openviking/ov.conf`：

```json
{
  "server": {
    "auth_mode": "api_key",
    "root_api_key": "<root-api-key>",
    "cors_origins": ["*"]
  },
  "storage": {
    "workspace": "/app/.openviking/data"
  },
  "embedding": {
    "dense": {
      "provider": "ollama",
      "api_base": "http://ollama:11434/v1",
      "api_key": "dummy",
      "model": "qllama/bge-large-zh-v1.5:q4_k_m",
      "dimension": 1024
    }
  },
  "vlm": {
    "provider": "openai",
    "api_base": "<vlm-api-base>",
    "api_key": "<vlm-api-key>",
    "model": "DeepSeek-V4.1-Flash"
  }
}
```

这个文件里有明文密钥，创建后收紧权限：

```bash
chmod 600 /home/work/data/.openviking/ov.conf
```

| 配置项 | 取值 | 说明 |
|-|-|-|
| `server.auth_mode` | `api_key` | 由 OpenViking 管理账号与密钥。容器内服务监听 `0.0.0.0`，必须开启认证；没有配置时服务进入 `dev` 模式，而 `dev` 模式不允许监听回环以外的地址，会拒绝启动 |
| `server.root_api_key` | `<root-api-key>` | 根密钥，只用于管理操作 |
| `server.cors_origins` | `["*"]` | 允许跨域，便于浏览器端直连调试 |
| `storage.workspace` | `/app/.openviking/data` | 数据根目录。容器的工作目录是 `/app/.openviking`，官方默认值 `./data` 解析后就是这个路径 |
| `embedding.dense.provider` | `ollama` | 使用 Ollama 的 OpenAI 兼容 embedding 接口 |
| `embedding.dense.api_base` | `http://ollama:11434/v1` | 使用编排网络里的服务名，不能写 `127.0.0.1` |
| `embedding.dense.api_key` | `dummy` | Ollama 不校验密钥，填一个占位值即可 |
| `embedding.dense.model` | `qllama/bge-large-zh-v1.5:q4_k_m` | 面向中文检索的向量模型 |
| `embedding.dense.dimension` | `1024` | 必须与模型实际输出的维度一致 |
| `vlm.provider` | `openai` | VLM 网关是 OpenAI 兼容接口 |
| `vlm.api_base`、`vlm.api_key`、`vlm.model` | 按网关填写 | 摘要、记忆抽取和 VikingBot 都使用这个模型 |

补充两点：

- 密钥可以写成 `${OV_ROOT_API_KEY}` 这样的形式，由容器的环境变量注入。引用的变量不存在时，服务会启动失败。
- VLM 也可以指向 Ollama 上的本地对话模型。官方文档给出的写法是 `provider` 为 `litellm`、`model` 为 `ollama/<模型名>`、`api_base` 为 `http://ollama:11434`，并用 `extra_request_body` 传入 `{"think": false}` 关闭思考模式。这种做法本文没有实测。

### 3.6 首次启动

第一次启动先不启用 VikingBot。VikingBot 要用数据面密钥访问服务，而数据面密钥需要服务启动之后才能创建（见第四章），所以这里只启动服务端，第五章再启用 VikingBot。

```bash
cd /home/work/init/docker-compose
docker compose -f docker-compose.ovk.yml up -d ollama openviking
docker compose -f docker-compose.ovk.yml ps
```

首次启动会拉取 OpenViking 镜像，需要等待一会儿。两个容器都显示 `(healthy)` 说明启动成功：

```
NAME        IMAGE          STATUS                    PORTS
ollama      ollama/ollama  Up (healthy)              11434/tcp
openviking  ...:v0.5.10    Up (healthy)              0.0.0.0:8008->8008/tcp
```

### 3.7 健康检查

```bash
curl -s http://127.0.0.1:8008/health
# {"status":"ok","healthy":true,"version":"v0.5.10","auth_mode":"api_key"}

curl -s http://127.0.0.1:8008/ready
# {"status":"ready","checks":{"agfs":{"status":"ok","checks":{"filesystem":"ok"}},"vectordb":"ok","api_key_manager":"ok","embedding":"ok","ollama":"ok"}}
```

- `/health` 表示进程存活，不需要认证。
- `/ready` 检查存储、向量库、密钥管理和 embedding 链路，全部通过才返回 200，否则返回 503。`ollama` 一项为 `ok`，说明配置里用到的 Ollama 服务可以连通。

Web Studio 的地址是 `http://127.0.0.1:8008/studio`。

## 四、创建账号与数据面密钥

root key 不能访问业务数据。客户端、MCP 和 VikingBot 的日常调用要使用用户密钥（user key）。先用 root key 创建账号和第一个管理员用户：

```bash
curl -s -X POST http://127.0.0.1:8008/api/v1/admin/accounts \
  -H "X-API-Key: <root-api-key>" \
  -H "Content-Type: application/json" \
  -d '{"account_id":"dev","admin_user_id":"alice"}'
# {"status":"ok","result":{"account_id":"dev","admin_user_id":"alice","user_key":"<user-key>"}}
```

`user_key` 只在创建时返回，要立即保存。之后的请求把它放在 `X-API-Key` 请求头或 `Authorization: Bearer` 里：

```bash
curl -s "http://127.0.0.1:8008/api/v1/fs/ls?uri=viking://" -H "X-API-Key: <user-key>"
```

密钥遗失或者需要更换时，用 root key 重新签发，旧密钥随即失效：

```bash
curl -s -X POST http://127.0.0.1:8008/api/v1/admin/accounts/dev/users/alice/key \
  -H "X-API-Key: <root-api-key>" -H "Content-Type: application/json" -d '{}'
# {"status":"ok","result":{"user_key":"<new-user-key>"}}
```

## 五、启用 VikingBot

VikingBot 是 OpenViking 内置的对话式 Agent。启用后，服务端会在同一个容器里拉起 Bot 网关，并在自己的端口上代理 Bot 接口。

**第一步**，把下面的 `bot` 段合并进已有的 `ov.conf`，填入第四章得到的 user key：

```json
{
  "bot": {
    "ov_server": {
      "api_key_type": "user",
      "api_key": "<user-key>"
    }
  }
}
```

**第二步**，在编排文件的 `command` 末尾加上 `"--with-bot"`：

```yaml
    command: [
      "openviking-server",
      "--config", "/app/.openviking/ov.conf",
      "--host", "0.0.0.0",
      "--port", "8008",
      "--with-bot"
    ]
```

**第三步**，重建容器并验证：

```bash
cd /home/work/init/docker-compose
docker compose -f docker-compose.ovk.yml up -d --no-deps openviking

curl -s http://127.0.0.1:8008/bot/v1/health
# {"status":"healthy","version":"0.5.10",...}

curl -s -X POST http://127.0.0.1:8008/bot/v1/chat \
  -H "X-API-Key: <user-key>" -H "Content-Type: application/json" \
  -d '{"message":"只回复两个字：正常","session_id":"smoke-test"}'
```

说明：

- Bot 网关在容器内监听 `127.0.0.1:18790`，不需要把 18790 发布到宿主机，Bot 接口统一通过 `8008` 访问。
- Bot 默认沿用根配置里的 `vlm` 模型，不需要另外配置 `bot.agents`。
- 调用 Bot 接口要使用 user key 或 admin key，使用 root key 会返回 403。
- 不需要 VikingBot 时，去掉 `--with-bot` 即可，服务端的其他功能不受影响。

## 六、功能验证

### 6.1 验证向量接口

在 OpenViking 容器里直接调用 Ollama，确认编排网络和模型都正常：

```bash
docker exec -i openviking python - <<'PY'
import json, urllib.request
req = urllib.request.Request(
    "http://ollama:11434/v1/embeddings",
    data=json.dumps({"model": "qllama/bge-large-zh-v1.5:q4_k_m", "input": "测试"}).encode(),
    headers={"Content-Type": "application/json", "Authorization": "Bearer dummy"},
    method="POST",
)
resp = json.load(urllib.request.urlopen(req, timeout=60))
print(len(resp["data"][0]["embedding"]))
PY
# 1024
```

### 6.2 写入资源并检索

先准备一份示例文件：

```bash
cat > verify-sample.md <<'EOF'
# 部署验证

这是一份用于验证 OpenViking 本地部署的示例文档。
文档里记录了三项内容：向量模型是 qllama/bge-large-zh-v1.5，向量维度是 1024，服务端口是 8008。
EOF
```

然后写入并检索：

```bash
# 1) 上传本地文件，得到 temp_file_id
curl -s -X POST http://127.0.0.1:8008/api/v1/resources/temp_upload \
  -H "X-API-Key: <user-key>" -F "file=@verify-sample.md"
# {"status":"ok","result":{"temp_file_id":"<temp-file-id>"}}

# 2) 用 temp_file_id 写入资源
curl -s -X POST http://127.0.0.1:8008/api/v1/resources \
  -H "X-API-Key: <user-key>" -H "Content-Type: application/json" \
  -d '{"temp_file_id":"<temp-file-id>"}'
# {"status":"ok","result":{"status":"success","task_id":"...","root_uri":"viking://resources/verify-sample"}}

# 3) 等待几秒让后台完成索引，然后做语义检索
curl -s -X POST http://127.0.0.1:8008/api/v1/search/find \
  -H "X-API-Key: <user-key>" -H "Content-Type: application/json" \
  -d '{"query":"示例文档里记录的向量维度是多少","limit":3}'
```

- 写入返回的 `root_uri` 是一个目录，读取时要落到目录下的具体文件。
- 资源刚写入时还在后台建立索引。这段时间内删除它会返回 `409`，并带有 `conflict_type: path_busy`，等几秒后重试即可。
- 检索结果按 `memories`、`resources`、`skills` 分组返回。在 `resources` 里能找到刚写入的内容，说明从摄入、向量化到检索的整条链路正常。参考值：相关查询的得分多在 0.75–0.87 之间。

验证完成后删除示例资源：

```bash
curl -s -X DELETE "http://127.0.0.1:8008/api/v1/resources?uri=viking://resources/verify-sample&recursive=true" \
  -H "X-API-Key: <user-key>"
```

### 6.3 验证 MCP

MCP 接口位于 `http://127.0.0.1:8008/mcp`，同样使用 user key，root key 会返回 403。

```bash
curl -s -X POST http://127.0.0.1:8008/mcp \
  -H "X-API-Key: <user-key>" -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

响应是 SSE 流，取 `data:` 行里的 JSON。v0.5.10 开源版的 MCP 共 18 个工具：

```
add_resource  add_skill  download  edit  find  find_mcp_tools  glob  grep
invoke_mcp_tool  list  mv  read  remember  rm  search  session_history  tree  write
```

下列需求不在 MCP 工具里，改用 CLI 或 HTTP 接口：

| 需求 | 替代方式 |
|-|-|
| 健康检查 | `ov health` 或 `GET /health` |
| ACL、用户与组管理 | `ov acl …` 或对应的 admin HTTP 接口 |
| 隐私配置 | `ov privacy …` |
| Watch 任务管理 | `ov task watch` |
| 规则检索 | `POST /api/v1/rules/search` |

## 七、客户端接入

在客户端机器上安装 `ov` CLI，并在 `~/.openviking/ovcli.conf` 里填写服务地址与 user key：

```bash
npm install -g @openviking/cli
```

```json
{
  "url": "http://127.0.0.1:8008",
  "api_key": "<user-key>"
}
```

```bash
ov health
ov ls viking://
```

- 跨机器访问时，`url` 填写服务所在机器的地址。服务端口默认发布在所有网卡上，建议通过 SSH 隧道访问，或者在前面加一层 HTTPS 反向代理。
- 在 DeepSeek Harness 等编码智能体里使用时，按官方的 Agent 接入文档安装对应插件，插件读取同一份 `ovcli.conf`。

## 八、日常运维

```bash
cd /home/work/init/docker-compose

# 启动、停止、重启
docker compose -f docker-compose.ovk.yml up -d ollama openviking
docker compose -f docker-compose.ovk.yml stop ollama openviking
docker compose -f docker-compose.ovk.yml restart openviking

# 状态与日志
docker compose -f docker-compose.ovk.yml ps
docker compose -f docker-compose.ovk.yml logs -f openviking
docker logs ollama --tail 50

# 健康检查
curl -s http://127.0.0.1:8008/health
curl -s http://127.0.0.1:8008/ready
curl -s http://127.0.0.1:8008/bot/v1/health
```

启用 VikingBot 后，它的日志在容器的 `/app/.openviking/data/bot/logs/vikingbot.log`。

### 8.1 备份

备份要在停服之后进行。服务运行时打包会与写入相互竞争，得到的压缩包前后不一致。下面的做法借助一个临时容器来打包，数据目录属于 root 时也不需要 `sudo`：

```bash
cd /home/work/init/docker-compose
docker compose -f docker-compose.ovk.yml stop openviking

BK=openviking-$(date +%Y%m%d-%H%M%S).tar.gz
docker run --rm --user 0:0 \
  -v /home/work/data/.openviking:/source:ro \
  -v /home/work/data/openviking-backups:/backup \
  alpine:3.24 \
  sh -c "tar -C /source -czf /backup/$BK . && cd /backup && sha256sum $BK > $BK.sha256"

docker compose -f docker-compose.ovk.yml up -d --no-deps openviking
```

- 压缩包里包含 `ov.conf`，也就是全部明文密钥，要按密钥文件保管。
- 数据目录为 3.2 GB 时，压缩包约 0.9 GB，可以作为容量估算的参考。
- 只需要导出部分数据时，可以使用官方的 OVPack（`ov backup`、`ov export`）。数据量较大时，按官方备份手册用 `--max-part-size` 分片。

### 8.2 恢复

恢复会用备份整体替换当前的配置与数据，操作前先确认现有数据已经不再需要。

```bash
cd /home/work/init/docker-compose
docker compose -f docker-compose.ovk.yml stop openviking

mv /home/work/data/.openviking /home/work/data/.openviking.before-restore
mkdir -p /home/work/data/.openviking

docker run --rm --user 0:0 \
  -v /home/work/data/.openviking:/target \
  -v /home/work/data/openviking-backups:/backup:ro \
  alpine:3.24 \
  tar -C /target -xzf /backup/<备份文件名>.tar.gz

docker compose -f docker-compose.ovk.yml up -d --no-deps openviking
curl -s http://127.0.0.1:8008/ready
```

恢复后用 `/ready` 和一次检索确认数据可用。建议把备份恢复到相同的 OpenViking 版本和相同的 embedding 配置（模型与维度）上，并先在测试环境演练一次恢复流程。

## 九、排障速查

| 现象 | 原因与处理 |
|-|-|
| 启动时提示找不到配置文件 | `ov.conf` 不在挂载目录里，或者挂载路径写成了 `~`。确认 `/home/work/data/.openviking/ov.conf` 存在，挂载使用绝对路径 |
| 监听 `0.0.0.0` 时拒绝启动 | 没有开启认证。设置 `server.auth_mode` 为 `api_key`，并填写 `server.root_api_key` |
| `/ready` 返回 503，`ollama` 为 `unreachable` | Ollama 容器没有运行，或者 `api_base` 没有使用服务名 `ollama` |
| `/ready` 返回 503，`embedding` 异常 | 检查 `embedding.dense` 的各项配置，特别是模型名和 `dimension` |
| 启动失败，日志提示某个 `${变量}` 没有设置 | `ov.conf` 引用的环境变量在容器里不存在。补上这个变量，或者改写成字面量 |
| 调用数据接口返回 401 | 密钥填写有误或者已经失效。用 root key 重新签发 user key，并同步更新客户端配置和 `bot.ov_server.api_key` |
| MCP 或 Bot 接口返回 403 | 使用了 root key。改用 user key 或 admin key |
| `/bot/v1/health` 返回 503 | `command` 里没有 `--with-bot`，或者 `bot.ov_server.api_key` 不正确 |
| 删除刚写入的资源返回 409 `path_busy` | 资源还在后台建立索引，等几秒后重试 |
| 检索得分出现 `1e31` 这类异常大的数值 | 向量维度与 `dimension` 不一致。改正配置后清空数据目录，重新写入 |

## 十、注意事项

1. **密钥分级**：`root_api_key` 只用于管理操作，不写入客户端配置、日志或代码仓库；访问业务数据一律使用 user key。
2. **向量维度必须一致**：`embedding.dense.dimension` 要与模型实际输出的维度一致，本文的模型是 1024 维。更换 embedding 模型或者修改维度之后，已有的向量不可用，需要重建索引。
3. **模型的上下文窗口**：`qllama/bge-large-zh-v1.5:q4_k_m` 的上下文长度是 512 token，更长的输入在向量化时会被截断，只保留前 512 token。对长文档的召回效果有更高要求时，可以换用上下文更长的模型，并同步修改 `dimension`。
4. **`api_base` 使用服务名**：容器内访问 Ollama 的地址必须是 `http://ollama:11434/v1`。
5. **单实例限制**：本地向量后端会用文件锁独占数据目录，同一份数据不能同时挂载给多个 OpenViking 实例。需要多副本时，改用远程向量后端。
6. **跨域来源**：`cors_origins` 设为 `["*"]` 是为了方便本地调试。对外提供服务时，把它收敛到实际的前端来源。
7. **内容写入默认不创建快照**：通过内容接口写入文件时，默认不保存快照。需要保留版本时，在请求里显式传入 `use_snapshot=true`。
8. **元数据存储**：不额外配置时，账号、任务等元数据使用基于文件的默认后端。v0.5.10 提供统一的 `storage.meta_store`，支持 `sqlite`、`mysql`、`postgres`、`http` 和 `file`，其中 `sqlite` 适用于单机部署。`file` 以及独立的 `account_store`、`task_store`、`watch_store`、`compile_store` 配置均已弃用，新部署不要再使用。启用 `sqlite` 需要在 `params.encryption_key` 里提供 Base64 编码的 32 字节密钥，可以用 `openssl rand -base64 32` 生成，具体写法见官方的服务端配置文档。这种做法本文没有实测。
9. **不支持目录 TTL**：`server.ttl_adapter` 和各级 `ttl` 配置不再有效，通过配置接口写入带 `ttl` 的字段会返回 400。
10. **Working Memory 默认关闭**：会话提交时仍会保存原始消息并提取长期记忆，只是不生成摘要。需要这项功能时，在 Web Studio 或策略接口里显式开启。

## 附录 A：验证环境

| 项目 | 值 |
|-|-|
| 操作系统 | Ubuntu 24.04.4 LTS，x86_64，4 vCPU |
| Docker / Compose | Docker 29.8.0，Compose v5.5.1 |
| OpenViking 镜像 | `openviking-cn-beijing.cr.volces.com/volcengine/openviking:v0.5.10` |
| OpenViking 镜像摘要 | `sha256:d445cd6d5216f3a06b193128464cc326575dc456568ccb2ef97bdf8476c46285` |
| Ollama 镜像 | `ollama/ollama`，验证时的摘要为 `sha256:b86366bb528bbf7f1424435d165028497a5b69bf6ddb4fa5a87102e2b79f44fb` |
| 镜像内版本 | `openviking 0.5.10`，`openviking-sdk 0.1.17`，Python 3.13.18 |

2026-12-21 的验证结果：

| 验证项 | 结果 |
|-|-|
| `/health` | `status` 为 `ok`，版本 `v0.5.10`，`auth_mode` 为 `api_key` |
| `/ready` | `agfs`、`vectordb`、`api_key_manager`、`embedding`、`ollama` 五项全部为 `ok` |
| 向量接口 | 返回 1024 维，单条短文本的向量化耗时约 0.14 秒 |
| 语义检索 | 相关查询的 Top 1 得分在 0.76–0.87 之间 |
| VikingBot | `/bot/v1/health` 返回 `healthy` |
| MCP | `tools/list` 返回 18 个工具 |

## 附录 B：参考文档

官方文档站点跟随最新版本。涉及 v0.5.10 的具体行为，以该版本的发布说明为准。

- [自建服务部署](https://docs.openviking.ai/zh/operate/deployment/self-hosted)
- [服务端配置（ov.conf）](https://docs.openviking.ai/zh/reference/config/server)
- [身份认证配置](https://docs.openviking.ai/zh/operate/security/authentication)
- [openviking-server 命令参考](https://docs.openviking.ai/zh/reference/cli/openviking-server)
- [VikingBot](https://docs.openviking.ai/zh/agents/vikingbot)
- [向量后端](https://docs.openviking.ai/zh/operate/storage/vector-backends)
- [备份与恢复运维手册（OVPack）](https://docs.openviking.ai/zh/operate/storage/backup-and-restore)
- [DeepSeek Harness 接入](https://docs.openviking.ai/zh/agents/dsh)
- [v0.5.10 发布说明](https://github.com/volcengine/OpenViking/releases/tag/v0.5.10)
