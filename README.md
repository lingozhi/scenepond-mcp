# @scenepond/mcp-server 🎬 — Scenepond 全量工作室官方 MCP 服务

面向 **AI 漫剧 / 短剧工作室**、**电商视觉团队** 与 **AI Agent 开发者** 打造的 [Scenepond (`https://open.scenepond.ai`)](https://open.scenepond.ai) 官方 **Model Context Protocol (MCP)** 服务包。

只需 **一枚 Scenepond API Key**，即可在 **Claude Desktop、Cursor、Claude Code、Windsurf、Cherry Studio、Antigravity、Dify、n8n** 等任意 MCP 客户端里一句话跑通：
> **「剧本拆镜 / 商品卖点提炼 → 角色设定与白底图 100% 保真换场景 (1K/2K/4K) → 5s~45s 多镜头连续有声视频 + 自动落盘归档」**

---

## ✨ 核心特性

1. **双传输模式同时支持（本地 `stdio` + 云端远程 `Streamable HTTP`）**：
   - **本地 `stdio` 模式（`npx` 一键接入）**：支持**直接读取本地角色图/商品白底图**（自动走免费输入存储 `POST /v1/media/images` + SHA-256 去重缓存，彻底免自建 OSS/S3 图床），出片后可**自动下载原画 `.mp4` / `.png` 到本地目录**。
   - **远程 `Streamable HTTP` 模式（`/mcp` 多租户安全服务）**：支持 Docker 一键部署为云端远程端点（如 `https://mcp.scenepond.ai/mcp`），客户端直接通过请求头 `Authorization: Bearer sk-...` 隔离鉴权，默认自动沙箱屏蔽服务端本地磁盘读写并内置 SSRF 内网防护。
2. **智能混合等待 + 防重复扣费铁律**：
   - `POST /v1/tasks` 网络超时**绝不自动重发扣费请求**；旗舰 `bytedance/seedance-2.5/*` 自动注入 `Idempotency-Key` 并通过 `/v1/tasks/receipts/{key}` 无损恢复回执。
   - 生成工具默认开启安全短等待窗口（图片 35s、视频 25s，避开 Claude / Cursor 60s 客户端工具超时断连）：窗口内完成直接交付成品；仍在渲染则以非报错状态返回 `status: "in_progress"` 与 `task_id`，引导 AI 自动调用免费的 `scenepond_get_task` 跟进到底，彻底杜绝 Agent 误判重提导致双倍扣费。
3. **实时 `/api/pricing` Schema 自适应**：
   - 自动同步线上模型目录与 `parameters_schema`，跨 Seedance 2.5 (JS/CS/MS/Standard)、HappyWan 45s 口型同步、Wan 3.0、MiniMax、Seedream 5.5、Nano Banana 3、GPT Image 2.6 自动适配参数结构。

---

## 🚀 快速接入配置

前往 [https://open.scenepond.ai](https://open.scenepond.ai) 创建一枚 `sk-...` API Key 后：

### 方式一：本地 `npx` / Node 接入（Claude Desktop / Cursor / Cherry Studio / Windsurf 推荐）

发布到 npm 后可直接使用 `npx -y @scenepond/mcp-server`（本地开发调试时将 `command`/`args` 指向编译后的 `dist/cli.js`）：

```json
{
  "mcpServers": {
    "scenepond": {
      "command": "npx",
      "args": ["-y", "@scenepond/mcp-server"],
      "env": {
        "SCENEPOND_API_KEY": "sk-你的Scenepond密钥",
        "SCENEPOND_OUTPUT_DIR": "~/Downloads/scenepond"
      }
    }
  }
}
```

> 本地源码运行示例：
> ```bash
> cd integrations/scenepond-mcp
> bun install && bun run build
> ```
> 然后在客户端配置 `"command": "node"`, `"args": ["/绝对路径/integrations/scenepond-mcp/dist/cli.js"]`。

### 方式二：Claude Code 一键添加

```bash
claude mcp add scenepond -e SCENEPOND_API_KEY=sk-你的密钥 -- npx -y @scenepond/mcp-server
```

### 方式三：部署为官网远程云端服务（Streamable HTTP `/mcp` + Legacy SSE `/sse` 双兼容）

支持部署到 Railway 独立服务并绑定官网子域名（如 `https://mcp.scenepond.ai`），同时暴露新标准 `POST /mcp`（Streamable HTTP）和向下兼容的 `GET /sse` + `POST /messages`（Legacy SSE），以及对齐线上飞书监控的 `GET /healthz`（返回 `{"status":"ok"}`）：

```bash
# 生产启动示例（支持 Railway 内网调网关 + 对外返回公网成品域名）
SCENEPOND_BASE_URL=http://scenepond-api.railway.internal:3000 \
SCENEPOND_PUBLIC_BASE_URL=https://open.scenepond.ai \
SCENEPOND_MCP_HOST=0.0.0.0 \
SCENEPOND_MCP_PORT=8788 \
node dist/cli.js --transport http

# 或使用 Docker 构建启动
docker build -t scenepond-mcp .
docker run -d -p 8788:8788 --name scenepond-mcp scenepond-mcp
```

用户在支持远程 MCP 的客户端（Cursor / Cherry Studio / Windsurf / Dify / Coze / Web Agent）只需填写：
```json
{
  "mcpServers": {
    "scenepond": {
      "url": "https://mcp.scenepond.ai/mcp",
      "headers": {
        "Authorization": "Bearer sk-用户的Scenepond密钥"
      }
    }
  }
}
```
> 若使用仅支持旧版 HTTP+SSE 的客户端（如早期版本 Cherry Studio / Dify），将 `url` 填为 `https://mcp.scenepond.ai/sse` 即可自动兼容。

---

## 🧰 内置工具（10 Tools）、资源（2 Resources）与工作流模板（3 Prompts）

### Tools
| 工具名 | 用途 | 是否扣费 |
| :--- | :--- | :--- |
| `scenepond_list_models` | 查询线上实时模型目录、主力推荐标签与单价说明 | 免费只读 |
| `scenepond_get_model_schema` | 查询任意模型的精确 `parameters_schema` 与计费配置 | 免费只读 |
| `scenepond_check_balance` | 查询当前 API Key 剩余美元额度、累计用量与过期时间 | 免费只读 |
| `scenepond_upload_image` | 上传本地图片 / URL / Base64 到免费输入存储，返回 `scenepond-input://<uuid>` | 免费（带 SHA-256 缓存） |
| `scenepond_studio_director` | **漫剧多镜拆解导演** & **电商白底图换场景+短视频视觉导演**（输出结构化首帧/运镜 Prompt） | 按对话模型低价计费 |
| `scenepond_generate_image` | 漫剧角色关键帧生成 & 电商商品 100% 保真换场景精修（Seedream 5.5 / Nano Banana 3 1K~4K / GPT Image 2.6） | 按张计费 |
| `scenepond_generate_video` | 文生视频 / 首尾帧控场生视频 / 多角色参考一致性视频 / HappyWan 45s 口型同步长镜头 | 按秒计费 |
| `scenepond_edit_video` | 基于 `bytedance/seedance-2.5/video-edit` 对已有视频做画风重绘、光影改造或主体替换 | 按秒计费 |
| `scenepond_submit_task` | 通用原生 `POST /v1/tasks` 提交入口，前向兼容所有新上线异步模型 | 按模型计费 |
| `scenepond_get_task` | 免费轮询等待任务进度、通过 `idempotency_key` 恢复断网回执、获取/下载 14 天内成品 | 免费只读 |

### Resources & Prompts
- **Resources**：
  - `scenepond://guide/studio-playbook` — 工作室主力模型选型、免图床直传与防重扣指南
  - `scenepond://catalog/recommended-models` — 精选主力模型结构化清单
- **Prompts**：
  - `comic-drama-multishot` — 漫剧 / 短剧小说拆镜 → 角色锚点首帧 → 连续有声短剧工作流
  - `ecommerce-sku-hero-pack` — 电商白底图 → 2K/4K 保真换场景主图 → 5 秒高转化主图视频
  - `resume-or-download-task` — 粘贴 `task_id` 或 `idempotency_key` 免费取回并下载成品

---

## ⚙️ 环境变量一览

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `SCENEPOND_API_KEY` | 无 | Scenepond API Key (`sk-...`)；也可放 `~/.scenepond/config.json` |
| `SCENEPOND_BASE_URL` | `https://open.scenepond.ai` | Scenepond 网关地址 |
| `SCENEPOND_OUTPUT_DIR` | 无 | `stdio` 模式下自动将生成的 MP4 / PNG 下载落盘到该目录 |
| `SCENEPOND_MAX_RESERVATION` | `0` | 单次任务最大预扣额度熔断保护（`0` 为不限制） |
| `SCENEPOND_MCP_TRANSPORT` | `stdio` | 传输协议：`stdio` 或 `http` |
| `SCENEPOND_MCP_HOST` | `127.0.0.1` | HTTP 模式监听地址（Docker 中默认 `0.0.0.0`） |
| `SCENEPOND_MCP_PORT` | `8788` | HTTP 模式监听端口（亦兼容 `PORT`） |
| `SCENEPOND_MCP_PATH` | `/mcp` | Streamable HTTP 挂载路径 |
| `SCENEPOND_ALLOW_REMOTE_FS` | `0` | 远程 HTTP 模式下默认 `0` 禁用本地磁盘读写以确保多租户安全 |

## 📄 License

MIT License
