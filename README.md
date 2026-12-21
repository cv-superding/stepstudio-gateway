# Step Studio Gateway

把 STEPX 手机自带的 **Step Studio（studio.stepx.com）** 聊天模型包装成本机 **OpenAI 兼容 API**，供 dsh-go、Cherry Studio、Cline、OpenWebUI、任何 OpenAI SDK 客户端使用。

> ⚠️ **非官方项目**：接口来自 Step Studio 网页端私有协议逆向，与阶跃终端 / Step Studio 官方无关，接口可能随站点更新失效。请仅使用自己的账号，并遵守服务条款；不要用它绕过风控或批量滥用。
>
> 🔐 项目不包含任何登录凭据。你需要自己提供一个已登录 Step Studio 的 cookie（见下文）。

## 目录

- [功能](#功能)
- [工作原理](#工作原理)
- [环境要求](#环境要求)
- [快速开始](#快速开始)
- [接入 dsh-go](#接入-dsh-go)
- [接入其他 OpenAI 客户端](#接入其他-openai-客户端)
- [API 示例](#api-示例)
- [能力、限制与注意事项](#能力限制与注意事项)
- [运维命令](#运维命令)
- [环境变量](#环境变量)
- [安全说明](#安全说明)
- [故障排查](#故障排查)
- [开发与测试](#开发与测试)
- [项目结构](#项目结构)
- [致谢与许可](#致谢与许可)

## 功能

- **OpenAI 兼容接口**：`GET /v1/models`、`GET /v1/models/{id}`、`POST /v1/chat/completions`，支持普通 JSON 和 SSE 流式输出（`stream: true`），响应带 `x-request-id`。
- **Step Studio 模型**：`deepseek-flash[1m]`（页面上显示为 DeepSeek V4.1 Flash）、`step-5`、`auto`。
- **多轮对话**：每个模型只创建一个可复用的工作区项目（workspace project），每个 OpenAI 对话在项目里对应一个 Step Studio 会话（session）；新对话只新建会话，不消耗每日建项目额度。对话→会话映射保存在 `state.json`，网关重启会复用，不重复创建。
- **图片输入**：支持 OpenAI 的 `image_url`（`data:` URL 或 http(s) 链接）；图片自动上传为 Step Studio 项目附件。
- **工具调用（提示词级模拟）**：支持 OpenAI `tools` / `tool_choice` / `parallel_tool_calls`，把模型输出的 `<fn:invoke>` 文本解析成 `tool_calls`；收到 `role: "tool"` 结果后可继续多轮。内置宽松 JSON 修复（尾逗号、字符串内裸换行、代码围栏、漏写闭合标签）和解析失败后的一次全新会话重放重试。提示词明确禁止模型使用 Step Studio 云端的 `exec_command`/shell 等内置工具。
- **长请求保护**： Step Studio 对单次内容有约 1 MB 的审核上限，网关会自动摘取过长工具结果、截短较早历史消息，避免请求失败。
- **本机安全**：只监听 `127.0.0.1`，所有 `/v1/*` 请求需要 Bearer token；cookie 与 token 仅保存在本机 `600` 权限文件中。
- **自动启动（可选）**：附带一个 DSH 引擎侧插件，在引擎启动时自动拉起网关（不是界面插件，不需要）。
- **运维工具**：`manage.mjs`（状态/启停/重载/日志/导入 cookie）、`cleanup.mjs`（清理网关创建的旧项目，默认不动工作区项目）。

## 工作原理

```
你的客户端（dsh-go / SDK）
        │   OpenAI 格式：GET /v1/models、POST /v1/chat/completions、SSE
        ▼
本机网关 127.0.0.1:8789
        │   1. 校验 Bearer token
        │   2. 转换成 Step Studio 网页私有协议：
        │      cookie 登录 → 复用工作区项目 → 新建/复用会话(session) → WebSocket chat.send
        │      → 解析 message.append / turn.completed 事件
        │   3. 图片先上传到项目附件，再以 image ref 发送
        ▼
studio.stepx.com / studio-api.stepx.com（消耗账号的 Token 额度）
```

为什么不能直接把 OpenAI 客户端指向 `studio.stepx.com`？

- 它没有 `/v1/chat/completions`，认证不是 API Key 而是网页登录 cookie。
- Step Studio 用“项目（project）”承载工作区，项目内可以开多个“会话（session）”；消息通过 WebSocket 的 `chat.send` 发送，事件格式是它自己的（`message.append`、`turn.completed` 等）。网关每个模型只创建一个工作区项目，每个 OpenAI 对话只新建一个会话，不需要每次新建项目。
- 图片必须上传成项目附件再引用。
- 工具调用没有原生 function calling；本网关用提示词约定 `<fn:invoke>` 文本格式，再把模型输出解析成 OpenAI 的 `tool_calls`。
- 上游有约 1 MB 单次内容审核上限、每日新建项目数限制（新建会话不计入该项目创建次数）。

关于 OpenAI 协议：`/v1/chat/completions` 本身是**无状态**的，客户端每次请求都会带上完整 `messages`。网关内部把同一段对话增量续写到 Step Studio 的会话里只是缓存优化；一旦找不到已有会话（首次请求、状态丢失、项目被删），它会新建会话并发送完整历史。因此对外行为仍是标准 OpenAI 语义，而不是要求客户端自己维护 Step Studio 的会话。

网关就是这些差异的翻译层；对内是 Step Studio 私有协议，对外是标准 OpenAI 接口。

## 环境要求

- **Node.js**：建议 24（最低 20 可运行网关；导入 Android Cookies SQLite 数据库需要 22.5+ 自带的 `node:sqlite`，旧版请用 `--raw` 文本方式导入）。
- **npm**（安装两个依赖：`ws`、`ajv`）。
- 能访问 `studio.stepx.com` / `studio-api.stepx.com` 的网络。
- 一个已登录 Step Studio 的账号（例如 STEPX 手机自带的 Token Plan 额度）。
- 平台：Linux 已完整验证（包括 STEPX 手机的 Ubuntu 容器）。macOS / Windows 可运行 `node server.mjs`；`manage.mjs` 的进程管理依赖 `/proc`，在非 Linux 上请直接前台运行 `server.mjs` 或自行用 pm2/systemd/任务计划启动（见“运维命令”说明）。

## 快速开始

### 1. 获取代码并安装依赖

```sh
git clone https://github.com/cv-superding/stepstudio-gateway.git
cd stepstudio-gateway
npm install
```

### 2. 导入 Step Studio 登录 cookie

cookie 是 `studio.stepx.com` 的登录态，通常包含 `_utoken`（部分登录方式还有 `_uticket`、`_ckk` 等）。请只导入自己账号的 cookie，不要分享或提交到仓库。

#### 方式 A：Android 上的 Step Studio App（推荐给 STEPX 手机用户）

Step Studio App 是 `studio.stepx.com` 的 WebView 壳，登录态保存在它自己的 Cookies SQLite 数据库里：

```sh
# 在手机端（需要 root 或 Shizuku 提供的 shell）执行：
su -c 'cp /data/data/com.stepx.studio/app_webview/Default/Cookies /sdcard/Download/stepstudio-Cookies && chmod 644 /sdcard/Download/stepstudio-Cookies'
```

把 `/sdcard/Download/stepstudio-Cookies` 拷到运行网关的机器，然后：

```sh
node import-cookie.mjs /path/to/stepstudio-Cookies
```

如果 `/sdcard` 已经挂载在运行环境里，也可以省略路径，默认读取 `/sdcard/Download/stepstudio-Cookies`。

也可以在电脑上用 ADB 拉出数据库文件（需设备已授权）：

```sh
adb exec-out su -c 'cat /data/data/com.stepx.studio/app_webview/Default/Cookies' > stepstudio-Cookies
node import-cookie.mjs ./stepstudio-Cookies
```

> 不同手机/系统可能没有 `su`；也可以用 Shizuku 文件管理器或由 DSH 手机的 Android Shell 复制，核心目标只是拿到 `Cookies` 数据库文件。

#### 方式 B：浏览器登录（电脑用户）

1. 在浏览器打开 <https://studio.stepx.com/> 并完成登录。
2. 打开开发者工具 → **Network**（网络），随便点一个发往 `studio.stepx.com` 的请求。
3. 在请求头里找到 `Cookie:`，把整段值复制出来（形如 `name=value; name2=value2`）。
4. 保存到文件 `cookie-header.txt`，然后导入：

```sh
node import-cookie.mjs --raw cookie-header.txt
```

#### 导入说明

- 导入时会先请求 `/api/identity/me` 校验 cookie；成功后才写入 `cookie.txt`（权限 `600`，不会打印 cookie 值）。
- 网关每 2 秒检查一次 `cookie.txt`，替换文件后会自动重载登录态，无需重启。
- cookie 过期后重新执行上面的导入命令即可。

### 3. 启动网关

```sh
node manage.mjs start
node manage.mjs status
```

首次启动会在仓库目录生成随机网关令牌 `token.txt`（权限 `600`）。客户端请求时需要带上它：

```sh
TOKEN=$(cat token.txt)
curl -s http://127.0.0.1:8789/health
curl -s http://127.0.0.1:8789/v1/models \
  -H "Authorization: Bearer $TOKEN"
```

### 4. 接入客户端

接下来选择“接入 dsh-go”或“接入其他 OpenAI 客户端”配置即可。

### 复用已有项目（应急 / 节省建项目额度）

如果“每日建项目”额度已经用完，可以临时把一个**已有项目**作为工作区（项目内已有的“默认会话”不受影响；网关只会在里面新建标题为 `dsh-xxxxxxxx` 的会话）：

```sh
cat > workspace.json <<'JSON'
{
  "version": 1,
  "projects": {
    "deepseek-flash[1m]": "p_你的项目ID"
  }
}
JSON
node manage.mjs stop && node manage.mjs start
```

注意：

- 项目当前模型最好与映射的模型一致（`deepseek-flash[1m]` / `step-5` / `auto`）；不一致时只有非 `auto` 模型会在 `chat.send` 里显式覆盖，`auto` 会沿用项目默认模型。
- 网关只新建/删除自己的 `dsh-*` 会话，不碰项目里原有会话；但项目名、模型/构建配置、项目文件和沙箱是项目级共享的。介意的话，额度恢复后改用专用工作区项目。
- `cleanup.mjs` 不会删除非 `dsh-gateway-*` 命名的项目，所以复用你自己的项目不会被它清理。
- 映射文件是 `workspace.json`（权限 `600`，已加入 `.gitignore`），修改后需要重启网关才会生效。

### 新建工作区注意事项

- 网关创建新工作区项目后会自动调用 `POST /api/projects/{id}/sandbox/ensure` 初始化沙箱。如果不做这一步，新项目第一轮会返回 `工作区初始化失败：git checkout -b session/... origin/main`（`origin/main` 尚不存在）。若手动指定了一个还没初始化过的新项目，请先调用该接口，或在 Step Studio 里打开一次项目等它初始化完成。
- 遇到“尚未向客户端输出内容”前的上游 5xx/协议错误时，网关默认最多尝试 2 次（`STEPX_TURN_RETRIES`），每次换一个干净的会话重放完整上下文；失败的旧会话会被清理，避免工作区堆积残留会话。

## 接入 dsh-go

### 方式一：App 设置里添加渠道（最简单）

在 dsh-go 中打开：

`设置 › 模型 › 添加渠道`

- **兼容协议**：`OpenAI`
- **Base URL**：`http://127.0.0.1:8789/v1`
- **API Key**：`token.txt` 的内容（整个字符串）
- 名称随意，例如 `Step Studio`
- 点 **获取模型**（或手动添加）：
  - `deepseek-flash[1m]` —— DeepSeek V4.1 Flash，推荐日常/工具任务
  - `step-5` —— Step 5
  - `auto` —— Auto 自动路由
- 保存后，在模型选择里选择 Step Studio 模型即可。

> 图片能力：本仓库配置示例给三个模型都声明了 `input: [text, image]`。在 dsh-go 里如果手机输入图片时提示“不支持图片输入”，请确认引擎已加载新配置（重启一次 DSH 引擎），并确认选择了 `stepstudio` 下的模型而不是 `modlens-stepstudio` 之类的包装模型。

### 方式二：直接写入引擎 profile（dsh-go 手机版示例）

编辑 `~/.dsh/profiles/web/cordis.patch.yml`，在 `llm-pi-ai` 的 `providers` 下加入：

```yaml
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      stepstudio:
        displayName: Step Studio
        api: openai-completions
        baseURL: http://127.0.0.1:8789/v1
        apiKeyEnv: STEPX_GATEWAY_TOKEN
        models:
          - id: deepseek-flash[1m]
            name: DeepSeek V4.1 Flash · Step Studio
            contextWindow: 900000
            maxTokens: 65536
            input: [text, image]
          - id: step-5
            name: Step 5 · Step Studio
            contextWindow: 900000
            maxTokens: 65536
            input: [text, image]
          - id: auto
            name: Auto · Step Studio
            contextWindow: 900000
            maxTokens: 65536
            input: [text, image]
```

把令牌加入 `~/.dsh/.credentials.yaml` 的 `refs`（注意保留已有内容，`STEPX_GATEWAY_TOKEN` 的值就是 `token.txt` 的内容）：

```yaml
refs:
  STEPX_GATEWAY_TOKEN: <token.txt 中的值>
```

重启 DSH 引擎后即可在模型列表中看到这三个模型。

> 这是 `llm-pi-ai` 的普通模型渠道配置，不是 dsh-go 原生界面插件。若你的 `cordis.patch.yml` 已有 `llm-pi-ai` 条目，请合并到其中的 `providers` 下，不要重复写整个条目。

### 可选：让网关跟随 DSH 引擎自动启动

仓库里的 `plugin.mjs` 是一个**引擎侧 Cordis 插件**（不是 dsh-go 原生 UI 插件）：引擎启动时如果 `127.0.0.1:8789` 没有监听，就以 detached 方式拉起 `server.mjs`。在 `~/.dsh/profiles/web/cordis.patch.yml` 追加：

```yaml
- insert:
    - id: stepstudio-gateway-autostart
      name: /绝对路径/stepstudio-gateway/plugin.mjs
```

把路径替换成你克隆仓库后的真实绝对路径。不配置这个也能用，只要自己手动 `node manage.mjs start` 或让系统服务启动网关。

## 接入其他 OpenAI 客户端

以 OpenAI Python SDK 为例：

```python
from openai import OpenAI

client = OpenAI(
    base_url="http://127.0.0.1:8789/v1",
    api_key=open("token.txt").read().strip(),
)

resp = client.chat.completions.create(
    model="deepseek-flash[1m]",
    messages=[{"role": "user", "content": "你好"}],
)
print(resp.choices[0].message.content)
```

支持任何能设置 OpenAI Base URL / API Key / Model 的客户端（Cherry Studio、Cline、OpenWebUI、Continue 等）。网关是纯本机 HTTP，不需要公网 IP。

## API 示例

以下示例假定网关在 `127.0.0.1:8789` 运行，`TOKEN=$(cat token.txt)`。

### 模型列表

```sh
curl -s http://127.0.0.1:8789/v1/models \
  -H "Authorization: Bearer $TOKEN"
```

### 文本对话（非流式）

```sh
curl -s http://127.0.0.1:8789/v1/chat/completions \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "deepseek-flash[1m]",
    "messages": [{"role": "user", "content": "用一句话介绍自己"}],
    "stream": false
  }'
```

### 流式对话（SSE）

```sh
curl -N http://127.0.0.1:8789/v1/chat/completions \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "deepseek-flash[1m]",
    "messages": [{"role": "user", "content": "用一句话介绍自己"}],
    "stream": true
  }'
```

返回标准 `data: {"choices":[{"delta":{...}}]}` 和末尾 `data: [DONE]`。

### 图片输入

`image_url.url` 可以是 `data:image/png;base64,...` 或 `http(s)://...`。每轮最多 12 张、单张不超过 12 MB：

```sh
curl -s http://127.0.0.1:8789/v1/chat/completions \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "deepseek-flash[1m]",
    "messages": [{
      "role": "user",
      "content": [
        {"type": "text", "text": "用一句话描述这张图"},
        {"type": "image_url", "image_url": {"url": "data:image/png;base64,<base64数据>"}}
      ]
    }],
    "stream": false
  }'
```

### 工具调用

请求里带标准 OpenAI `tools` 声明即可；模型需要调用工具时，响应会返回 `finish_reason: "tool_calls"` 以及 `message.tool_calls`（包含 `id`、`name`、`arguments`）。把助手那条带 `tool_calls` 的消息和 `role: "tool"`（带相同 `tool_call_id`）的结果一起发回，就能继续下一轮。

重要：上游没有原生 function calling；网关通过提示词让模型输出纯文本 `<fn:invoke>{"name":"m_工具名","arguments":{...}}</fn:invoke>`，再在网关内解析并校验成 `tool_calls`。因此：

- 模型偶尔可能不用工具直接回答，或错误地尝试原生工具调用而得到 `unsupported call`；
- 工具密集的任务建议使用 `deepseek-flash[1m]`；
- 网关会严格按你的 `tools` schema 校验参数，坏 JSON 会明确报错而不是伪造成功。

## 能力、限制与注意事项

| 项目 | 说明 |
|---|---|
| 支持端点 | `GET /health`（无令牌，仅状态）、`GET /v1/models`、`GET /v1/models/{id}`、`POST /v1/chat/completions` |
| 不支持端点 | `/v1/responses`、embeddings、音频、文件等（返回 404） |
| 流式 | `stream: true` 返回 OpenAI SSE；上游失败会发 error 事件，不会伪装成功 |
| 图片 | `image_url`，data URL 或 http(s)；每轮最多 12 张、单张 ≤ 12 MB、自动上传为项目附件 |
| 工具调用 | 提示词级 `<fn:invoke>` 模拟，不是原生 function calling；支持 `tools`、`tool_choice` 的 `auto/none/required/指定函数`、`parallel_tool_calls` |
| 上下文 | 网关声明模型 `contextWindow: 900000`，实际可用长度受上游内容审核约 1 MB 限制 |
| 单次内容上限 | 上游约 1 MB（错误 `CORE_CONTENT_REVIEW_TOO_LARGE`）；网关默认 `STEPX_MAX_TURN_BYTES=1000000`，按 92% 目标自动摘取/截断历史 |
| 对话复用 | 每个模型一个工作区项目（`workspace.json`）+ 每对话一个会话（`state.json`）；重启会复用，不消耗项目创建额度 |
| 每日建项目上限 | Step Studio 限制每天新建项目数。正常情况下网关只需为每个模型创建一次工作区项目（`deepseek-flash[1m]`、`step-5`、`auto` 最多 3 个），之后新对话只建会话。额度用尽返回 `PROJECT_CREATE_LIMIT`，次日恢复 |
| 模型额度 | 消耗 cookie 所属账号的 STEPX Token Plan / Step Studio 额度；上游不可用、账号被风控或 cookie 过期时请求失败 |
| 模型行为 | 这是逆向的非官方接口；模型（尤其第三方模型）的能力、额度、可用性由上游决定，本网关无法保证 |
| 平台 | Linux 完整验证；macOS/Windows 可运行 `server.mjs`，但 `manage.mjs` 进程管理在非 Linux 上不可用（见下） |
| 服务条款 | 使用本工具可能违反 Step Studio/阶跃的服务条款；风险自负，请勿公开分享你的 cookie 或令牌 |

## 运维命令

Linux 下：

```sh
node manage.mjs status          # 端口/进程/健康状态、模型列表、cookie 是否有效
node manage.mjs start           # 后台启动（已在运行则跳过）
node manage.mjs stop            # 停止
node manage.mjs reload          # 发送 SIGHUP，重新读取 cookie.txt
node manage.mjs logs [行数]     # 查看 gateway.log 最近日志
node manage.mjs cookie [路径]   # 导入 cookie（= import-cookie.mjs）
node cleanup.mjs --dry-run            # 列出网关创建的旧项目（不删除）
node cleanup.mjs --all                # 删除所有旧项目（不含工作区项目）
node cleanup.mjs --all --include-workspace  # 连工作区项目一起删除（下次会重新建，慎用）
```

`manage.mjs` 通过 `/proc` 查找网关进程并发送信号，**仅适用于 Linux / Android 容器**。macOS/Windows 和没有 `/proc` 的环境可以：

```sh
node server.mjs
# 前台运行；Ctrl+C 停止，或交给 pm2 / systemd / launchd / Windows 任务计划
```

`server.mjs` 仅监听 `127.0.0.1`，用 `STEPX_GATEWAY_PORT` 可改端口。

`cleanup.mjs` 只删除名称以 `dsh-gateway-`、`magpie-`、`debug-`、`dsh-image-debug-` 开头的项目，不会动你自己创建的其他 Step Studio 项目。默认排除可复用的 `dsh-gateway-workspace-*` 工作区项目，确实要删时显式加 `--include-workspace`。默认只清理超过 15 分钟的；`--all` 立即全删。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `STEPX_GATEWAY_PORT` | `8789` | 监听端口（仅 127.0.0.1） |
| `STEPX_GATEWAY_TOKEN` | 读取 `token.txt` | `/v1/*` 的 Bearer 令牌 |
| `STEPX_COOKIE_FILE` | `./cookie.txt` | Step Studio cookie 文件（每 2 秒监视，变化自动重载） |
| `STEPX_STATE_FILE` | `./state.json` | 对话→项目映射文件 |
| `STEPX_WORKSPACE_FILE` | `./workspace.json` | 每个模型复用的工作区项目 ID |
| `STEPX_MAX_TURN_BYTES` | `1000000` | 估算的上游请求上限；超过时自动截短历史（按 92% 目标） |
| `STEPX_SSE_HEARTBEAT_MS` | `15000` | 流式响应无输出时发送 SSE `: keep-alive` 注释的间隔；设为 `0` 关闭 |
| `STEPX_ELIDE_TOOL_RESULTS` | `1` | 自动摘取过长工具结果（默认 6000 + 1500 字符） |
| `STEPX_PERSONA` | `1` | 是否附加会话模式提示词 |
| `STEPX_TURN_RETRIES` | `2` | 一轮在“尚未向客户端输出内容”前遇到协议/上游 5xx 错误时的总尝试次数（1–3）；每次重试都会换一个干净的 Step Studio 会话并重放完整上下文 |
| `STEPX_ENABLE_STEP5_TOOLS` | `0` | 为 `step-5` 强制开启工具（上游实测不推荐） |

首次启动且没有 `token.txt` 时，`manage.mjs start` 会生成随机 48 位十六进制令牌并写入 `token.txt`（权限 600）。

## 安全说明

- `cookie.txt`、`token.txt`、`state.json`、`workspace.json`、`gateway.log*` 已写入 `.gitignore`，**绝对不要提交或发给别人**（后两者不含凭证，但也已在忽略列表中）。
- cookie 等同于 Step Studio 登录态；token 是本地网关访问凭据。泄露后立即重新登录/重新生成。
- 网关只绑定 `127.0.0.1`，默认不对外网开放；不要把端口暴露到公网。
- 请求日志只打印模型名、消息数、工具数、图片数、字节数和耗时，不打印消息内容、cookie 或 token。
- `/health` 不需要令牌，但只返回是否可用、模型名和 `cookieValid` 布尔值，不返回账号信息。
- 图片/附件会上传到你的 Step Studio 项目，内容受 Step Studio 的隐私政策约束。

## 故障排查

| 现象 | 处理 |
|---|---|
| `/health` 显示 `cookieValid: false`，或返回 401 | cookie 过期：重新从手机 App 数据库（`import-cookie.mjs <路径>`）或浏览器（`import-cookie.mjs --raw cookie-header.txt`）导入 |
| 429 `PROJECT_CREATE_LIMIT` | Step Studio 今日建项目额度用尽（首次为某个模型创建工作区项目时触发）。明天再试；`cleanup.mjs` 可释放沙盒配额但不重置当日创建次数，且默认不会删工作区项目 |
| 502 `CORE_CONTENT_REVIEW_TOO_LARGE` | 历史太长超过上游审核上限；网关通常已自动截断。仍出现则调小 `STEPX_MAX_TURN_BYTES`，或清理/压缩会话 |
| 工具不被调用，或模型回复里出现 `unsupported call: m_xxx` | 上游模型偶发使用原生工具调用；这是提示词模拟协议的已知不稳定点。重试一次，或在会话里直接要求“调用 bash 工具”，或换 `deepseek-flash[1m]` |
| `model not found` / 模型列表少 | `/v1/models` 会从 `/api/chat-models` 拉取实时列表；`step-5-preview` 只是回退项。用 `deepseek-flash[1m]`、`step-5` 或 `auto` |
| 图片输入仍提示不支持（dsh-go） | 更新配置后重启 DSH 引擎，让 `input: [text, image]` 生效；确认选的是 `stepstudio` 而不是 `modlens-stepstudio` 包装模型 |
| 端口占用 / 自动启动没生效 | `node manage.mjs status`、`node manage.mjs logs`；自动启动插件只在端口未监听时拉起网关 |
| `manage.mjs` 找不到进程 | 确认是 Linux；其他系统直接 `node server.mjs` |
| 一直缺少 `state.json`/`workspace.json` 或项目丢失 | 网关会重新建会话/工作区项目，可能触发每日创建上限；检查文件权限，不要随意 `cleanup --include-workspace` |
| 上游升级协议后报错 | 本项目依赖逆向协议，可能失效；查看 `gateway.log`、提交 Issue 并附脱敏日志 |

## 开发与测试

```sh
npm test          # 离线单元测试，无需网络、cookie 或账号
```

测试覆盖：

- 宽松 JSON 修复（尾逗号/裸控制字符/漏闭合标签）后解析出工具调用；
- content part 为 `image_url` → ledger token / 记录图片；
- 非文本且非图片的 content part 被拒绝；
- 有工具时可见 `<fn:invoke>` 规则注入；
- dsh-go 79 个真实工具声明可通过 schema 校验并生成 preamble；
- `<fn:invoke>` 流式解析为经过 schema 校验的 tool call；
- 超长历史自动截断到目标字节数；
- 持久化状态恢复（跳过 unusable 状态）；
- 每日创建额度错误映射为 `PROJECT_CREATE_LIMIT`。
- 多个新对话只会创建一个工作区项目，每个对话各自创建会话。

可复现的测试夹具在 `test/fixtures/dsh-tools.json`（79 个 dsh-go 工具 schema）。

## 项目结构

```text
stepstudio-gateway/
├── server.mjs               # HTTP 服务：/health、/v1/models、/v1/chat/completions
├── provider/                # 逆向运行时（API、WS、ledger、工具协议、附件、状态）
│   ├── session.mjs          #   工作区项目 + 对话→会话映射、增量续写、持久化钩子
│   ├── transport.mjs        #   HTTP/WS 与 chat.send
│   ├── attachments.mjs      #   图片/文件上传（presign → TOS → confirm）
│   ├── ledger.mjs           #   消息归一化、图片 token
│   ├── tools.mjs            #   工具声明与纯文本 <fn:invoke> 协议
│   ├── parser.mjs           #   流式工具解析
│   ├── prompt.mjs           #   会话/工具提示词
│   └── ...                  #   errors、models、schema、stream、login
├── trim.mjs                 # 约 1 MB 上限保护与历史截断
├── manage.mjs               # 进程/日志/cookie 管理（Linux）
├── import-cookie.mjs        # 从 WebView SQLite 或原文导入 cookie
├── cleanup.mjs              # 清理网关创建的旧项目
├── plugin.mjs               # 可选：DSH 引擎自动启动插件
├── test/                    # 离线测试与 dsh-go 工具夹具
├── .github/workflows/       # GitHub Actions 测试
├── README.md
├── LICENSE
├── SECURITY.md
└── THIRD_PARTY_NOTICES.md
```

运行时生成且已被 git 忽略的文件：`cookie.txt`、`token.txt`、`state.json`、`workspace.json`、`gateway.log`。

## 致谢与许可

- 本仓库基于 [ddq568/opencode-stepx-auth](https://github.com/ddq568/opencode-stepx-auth)（MIT）的逆向实现进行扩展（图片附件、可见文本工具协议、长度保护、状态持久化、OpenAI HTTP 接口）。原文许可与改动说明见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
- `ws`、`ajv` 分别遵循 MIT 许可。
- 本项目使用 **MIT License**，见 [LICENSE](./LICENSE)。
- “Step Studio”“STEPX”“阶跃”等名称与商标归原权利人所有；本项目与官方无关，也未获官方认可。

## 已知限制 / 后续计划

- 工具调用是提示词模拟而非上游原生能力，稳定性受模型遵循度影响。
- 上游单次内容约 1 MB 上限与每日建项目额度是账号级限制；其中项目创建额度已通过“工作区项目 + 会话”复用大幅降到每个模型一次，但额度仍可能因其他使用或手动删除工作区而触发。
- `manage.mjs` 目前是 Linux `/proc` 实现，后续可改为 pid 文件以支持 Windows/macOS。
- 尚未提供 `npx` 一键安装包 / Docker 镜像 / 原生 dsh-go 状态面板；欢迎 PR。
- Step Studio 网页协议更新后可能需要调整 `provider/`。
