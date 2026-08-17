# dsh-plugin-vision-bridge — 设计文档（v0，待评审）

> 状态：需求访谈完成，设计待确认。本文只做设计，不包含实现代码。
> 目标环境：DeepSeek Harness `0.1.0-rc.6`，DSH Web GUI，本地 `link:` 安装到 `web` profile。

---

## 1. 背景与已确认的硬事实

1. DSH Web 的会话输入框**已经原生支持**：
   - 从剪贴板粘贴图片（`onPaste` 读取 `clipboardData.items` 中的文件）；
   - 拖拽图片到页面；
   - 草稿缩略图、删除、数量/大小校验。
   - 内置管道只接受 **PNG / JPEG / WebP / GIF**，并把图片序列化为
     `{ type: "image", mediaType, data: base64 }` 发送给宿主。

2. 当前宿主对**纯文本模型 + 图片输入**是主动拒绝的：
   - `dsh-host-apiproxy` 的 `sessions.prompt` 会检查当前模型
     `inputModalities`；不包含 `image` 时直接返回
     `attachment-error / MODEL_DOES_NOT_SUPPORT_IMAGES`，图片根本到不了 agent loop。
   - `dsh-llm-deepseek` 的序列化层也会对含图消息抛
     `UNSUPPORTED_CONTENT`。

3. 因此“让 DeepSeek 识图”在本插件中的含义是：
   **视觉 API 负责看图并生成英文文字描述；DeepSeek 只看到文字，但明确知道
   “用户上传了图片、以下是图片描述”**。这不是让 DeepSeek 直接接收像素。

4. harness 已有 `read_image` 工具（`dsh-tool-fs`，按文件路径读图），
   名称不能占用，本插件工具定名为 **`describe_image`**。

5. harness 的 `ctx.attachments` 是持久化图片的正式 seam：
   校验魔数、返回不可变 `ImageAttachmentRef`、提供 `readImage`。
   本插件不自己实现图片仓库，**复用 `ctx.attachments`**。

---

## 2. 产品范围

### 2.1 必须做

- 会话输入框保留原生**粘贴 / 拖拽**图片体验。
- 在输入框工具行新增一个**上传图片按钮**（文件选择器）。
- 发送时自动：
  - 把每张图片保存为 durable attachment；
  - 调用配置的 OpenAI 兼容视觉 API，用固定英语生成描述；
  - 在会话中追加**独立的、可回溯的图片展示消息**；
  - 在会话中追加**独立的 plugin/context 描述消息**，进入模型上下文；
  - 最终用户消息保持**纯文本**。
- 注册 **`describe_image`** 工具：模型可主动重读/追问某张已上传图片。
- 设置页：
  - OpenAI 兼容 API：`baseUrl`、`model`、`apiKey`（只写、读回脱敏）；
  - 描述提示词模板；
  - 图片大小/数量/像素限制；
  - 描述语言策略固定为 **English**。
- 视觉 API 失败时：**发送失败并恢复输入框草稿**，不静默降级。
- 中英文 UI，`Settings → General → Language` 切换即时生效。
- 明暗主题使用 `--dsw-alias-*` token。

### 2.2 明确不做（v1）

- 不做真正的多模态 LLM adapter / 模型切换。
- 不支持 PNG / JPEG / WebP / GIF 以外的格式。
- 不做 OCR 专有通道（文本识别可写在提示词模板里，由视觉模型完成）。
- 不在设置页显示第三方隐私提示（用户明确选择不显示）。
- 不发布到 GitHub；先本地开发、测试，发布由用户另行触发。
- 不做历史会话的数据迁移或旧图片回填。

---

## 3. 包身份与安装形态

| 项 | 值 |
| --- | --- |
| 目录 | `dsh-plugin-vision-bridge/`（repo root = package root） |
| `package.json#name` | `dsh-plugin-vision-bridge` |
| client factory `id` | `dsh-plugin-vision-bridge` |
| host plugin `name` | `dsh-plugin-vision-bridge` |
| locale namespace | `dsh-plugin-vision-bridge` |
| storage | `$DSH_HOME/storages/dsh-plugin-vision-bridge/` |
| 路由前缀 | `/dsh-plugin-vision-bridge/*` |
| profile loader | `- insert: { id: dsh-plugin-vision-bridge, name: 'dsh-plugin-vision-bridge' }` |

发布元数据（`repository` / `bugs` / `homepage` / `keywords` / `LICENSE` /
双语 README）在本地开发时一并准备好，但**不主动发版**。版本从 `1.0.0` 起步，
每次发布必须 `git tag v<version>` + GitHub Release（中文 + English release notes）。

---

## 4. 总体架构

```
┌───────────────────────────── 浏览器（client half）──────────────────────────────┐
│                                                                                  │
│  内置 InputBar                                                       插件 client │
│  paste / drop ──► draft images ◄── upload button（conversation.input.left）       │
│                            │                                                     │
│                            ▼ 发送                                               │
│        patched conversation.sendSession（本插件包装）                             │
│            │ 1. 序列化 imageIds → base64 + draftId + sessionId + text            │
│            ▼                                                                     │
│        POST /dsh-plugin-vision-bridge/prepare                                    │
│            │ 4. 成功：session.prompt([text], mode)                               │
│            │    失败：throw → InputHub 恢复草稿                                   │
│                                                                                  │
└───────────────────────────────┬──────────────────────────────────────────────────┘
                                │ HTTP（webServer）
┌───────────────────────────────▼──────────────────────────────────────────────────┐
│                                宿主（host half）                                 │
│                                                                                  │
│  prepare 路由                                                                    │
│    ├─ 校验 session / content / limits                                            │
│    ├─ ctx.attachments.saveImage() → ImageAttachmentRef                           │
│    ├─ OpenAI 兼容视觉 API（英文输出）                                             │
│    ├─ 幂等检查：同 draftId 已存在则复用                                          │
│    ├─ session.append("vision/image", …)          # 图片展示事件（非 surface）      │
│    ├─ session.append("user/message", context)    # 描述上下文消息（surface）       │
│    └─ 返回 { text }                                                              │
│                                                                                  │
│  describe_image 工具                                                             │
│    ├─ 从 session.events 中定位 vision/image（imageId / imageIds 或最新）          │
│    ├─ ctx.attachments.readImage()                                                │
│    ├─ 视觉 API → 英文描述                                                        │
│    └─ 返回 { description }                                                       │
│                                                                                  │
│  config 路由 + $DSH_HOME/storages/…/config.json（只写 key，读回脱敏）             │
└──────────────────────────────────────────────────────────────────────────────────┘
```

**关键判断：为什么要在 client 包装 `conversation.sendSession`？**

内置宿主的图片准入发生在 `sessions.prompt` RPC 的入口处，DeepSeek 这类纯文本
模型会在保存 attachment 之前就拒绝请求。可用的插件 seams 里：

- 不能重名注册 `prompt` 路由；
- 不能覆盖 DeepSeek adapter 的 provider 路由；
- `agent/pre-step` 在准入之后才发生，图片请求到不了那里；
- `llm/stream` 收到的是 deep-frozen 的 agent-loop 请求，不适合改写。

因此 v1 采用**最小侵入的 client-side 包装**：只包装
`ctx.get("conversation").sendSession`，在图片真正进入宿主 prompt 前先完成
“存图 + 描述 + 追加可回溯消息”，然后以纯文本调用原有 `session.prompt`。
该包装在 fiber dispose 时恢复原方法，HMR 不会永久污染服务对象。

> 这是本项目最大的外部契约风险点，见 §11。

---

## 5. 宿主路由契约

统一响应信封：`{ ok: true, ... }` 或
`{ ok: false, error: { code, message, details? } }`。
每个路径只注册一次，内部按 `req.method` 分发。

### 5.1 `GET /dsh-plugin-vision-bridge/config`

返回脱敏配置：

```json
{
  "ok": true,
  "config": {
    "vision": {
      "baseUrl": "https://api.example.com/v1",
      "model": "qwen-vl-max",
      "apiKey": "",
      "prompt": "…",
      "timeoutMs": 60000
    },
    "limits": {
      "maxImageBytes": 5242880,
      "maxImagesPerMessage": 20,
      "maxMessageImageBytes": 104857600,
      "maxImagePixels": 40000000
    }
  },
  "secretSet": {
    "vision.apiKey": true
  }
}
```

### 5.2 `POST /dsh-plugin-vision-bridge/config`

```json
{
  "config": { "vision": { "…": "…" }, "limits": { "…": 123 } },
  "clearSecrets": ["vision.apiKey"]
}
```

规则（对齐 `dsh-plugin-notify` 的密钥写法）：

- `apiKey` 为空字符串 = 保留旧值；
- 非空 = 替换；
- `clearSecrets` 中列出的路径 = 清空；
- 响应返回脱敏后的完整配置。

### 5.3 `POST /dsh-plugin-vision-bridge/prepare`

请求（client 构造）：

```json
{
  "sessionId": "<session id>",
  "text": "用户输入的原始文本",
  "images": [
    {
      "draftId": "<browser draft attachment id，幂等键>",
      "mediaType": "image/png",
      "data": "<canonical base64>",
      "name": "screenshot.png"
    }
  ]
}
```

处理流程：

1. `sessionId` 必须存在（`ctx.sessions.get(sessionId)`）。
2. 对每张图：
   - base64 canonical 校验；
   - mediaType 白名单校验；
   - 数量/单张/总量/像素限制校验（失败为 4xx，不落任何事件）；
   - `ctx.attachments.saveImage()`。
3. 幂等检查：在 `session.events` 中查找 `vision/image` 事件且
   `data.images[].draftId` 命中。命中的图跳过视觉 API 调用与事件追加，
   复用已有 `attachmentId + description`；只有新增图才调用视觉 API。
4. 对所有**新增**图片调用视觉 API（固定英语输出，超时上限
   `vision.timeoutMs`）。任何一张失败 → 整体失败，**不追加任何事件**。
5. 全部成功后按图片顺序追加：
   - 一个 `vision/image` 事件（展示 + 授权 + 幂等）；
   - 一个 `user/message` 插件上下文消息（描述进入模型 surface）。
6. 返回：

```json
{
  "ok": true,
  "text": "<原样返回请求中的 text>",
  "images": [
    {
      "draftId": "<draftId>",
      "attachmentId": "<attachmentId>",
      "mediaType": "image/png",
      "bytes": 12345,
      "width": 1280,
      "height": 720,
      "name": "screenshot.png",
      "description": "English description …"
    }
  ]
}
```

错误码（稳定机器码，宿主不返回人类文案）：

| code | 含义 |
| --- | --- |
| `invalid-session` | session 不存在 |
| `invalid-content` | content 结构非法 |
| `invalid-image-base64` | base64 非 canonical |
| `unsupported-image-type` | MIME 或魔数不在 PNG/JPEG/WebP/GIF |
| `too-many-images` | 超过 `maxImagesPerMessage` |
| `image-too-large` | 单张超过 `maxImageBytes` |
| `images-too-large` | 合计超过 `maxMessageImageBytes` |
| `image-pixels-exceeded` | 超过 `maxImagePixels` |
| `vision-not-configured` | baseUrl / model 为空 |
| `vision-api-failed` | 视觉 API 非 2xx / 响应不可解析 |
| `vision-api-timeout` | 视觉 API 超时 |

### 5.4 视觉 API 调用格式（OpenAI 兼容）

```
POST {baseUrl 去尾斜杠}/chat/completions
Authorization: Bearer <apiKey>     # apiKey 为空时省略
Content-Type: application/json

{
  "model": "<config.vision.model>",
  "stream": false,
  "max_tokens": 1024,
  "messages": [
    {
      "role": "user",
      "content": [
        { "type": "text", "text": "<config.vision.prompt>" },
        {
          "type": "image_url",
          "image_url": {
            "url": "data:<mediaType>;base64,<data>"
          }
        }
      ]
    }
  ]
}
```

- 成功解析 `choices[0].message.content`，要求为非空字符串。
- 固定英文：默认 prompt 以 `Respond in English only.` 结尾；
  配置模板允许用户替换整段，但插件不再提供语言选择。
- `max_tokens: 1024` 先作为常量；如果实测需要可提升为配置项。

---

## 6. 会话事件模型（可回溯性设计）

### 6.1 `vision/image` — 图片展示事件（非 surface，不进模型历史）

```json
{
  "type": "vision/image",
  "data": {
    "message": {
      "content": [
        {
          "type": "image",
          "attachment": {
            "attachmentId": "<id>",
            "mediaType": "image/png",
            "bytes": 12345,
            "width": 1280,
            "height": 720,
            "name": "screenshot.png"
          }
        }
      ]
    },
    "images": [
      {
        "draftId": "<browser draft id>",
        "attachment": { "…": "…" },
        "name": "screenshot.png",
        "description": "English description …"
      }
    ]
  }
}
```

设计要点：

- 是普通 session event，可持久化、可回溯；但**不声明 `surfaceOp`**，
  因此 `deriveMessages()` 永远不会把原图交给模型。
- `data.message.content` 使用标准 `image` block 形状。这是给宿主
  `readAttachment` 授权看的：现有 `imageInEvent` 会扫描 `data.message`，
  因此 client 可通过 `conversation.resolveImage(sessionId, attachment)`
  加载缩略图。
- `draftId` 是幂等键，用于“prepare 成功但后续 prompt 失败后用户重试”的去重。

### 6.2 描述上下文消息 — `user/message`（surface，模型可见）

每张新图追加一条，source 为插件上下文：

```json
{
  "type": "user/message",
  "surfaceOp": "append",
  "data": {
    "id": "<uuid>",
    "role": "user",
    "content": [
      {
        "type": "text",
        "text": "The user attached image 1 (screenshot.png, 1280×720, attachmentId: <attachmentId>).\nThe following is an English description of that image:\n\n<description>"
      }
    ],
    "source": {
      "kind": "plugin",
      "plugin": "dsh-plugin-vision-bridge",
      "form": "notice",
      "summary": "Image 1 described"
    }
  }
}
```

- 该消息独立进入模型历史，**明确声明“用户上传了图片 + 这是描述”**。
- 显示层走内置 `context` 消息气泡，不需要本插件渲染。
- 原始用户消息随后由 `session.prompt([{ type: "text", text }])` 追加，
  保持纯文本。

### 6.3 最终消息顺序

```
… 历史 …
vision/image            (图片 1 展示)
user/message (plugin)   (图片 1 描述上下文)
vision/image            (图片 2 展示)
user/message (plugin)   (图片 2 描述上下文)
user/message (user)     (用户原始纯文本，可为空字符串)
assistant/message       (DeepSeek 回复)
```

---

## 7. `describe_image` 工具契约

| 字段 | 值 |
| --- | --- |
| 工具名 | `describe_image` |
| 参数 | `{ imageId?: string, imageIds?: string[], prompt?: string }` |
| 缺省 | 不传 `imageId` / `imageIds` 时读取当前会话**最新**的 `vision/image` |
| `prompt` | 可选；本次调用临时覆盖 `vision.prompt`（trim 后为空则回退默认），用于模型按需提取特定信息（如“读取报错信息”“按钮是什么颜色”） |
| 输出值 | `{ description: string }` |
| 模型可见结果 | `[{ type: "text", text: description }]` |
| 并发 | 不声明 `isConcurrencySafe` → 默认 exclusive |
| 错误 | 找不到图片 / 视觉 API 失败时抛错，走标准 `isError` 工具结果 |

执行流程：

1. `exec.agent.session.events` 从后向前扫描 `vision/image`；
2. 单个 `imageId` 或 `imageIds` 数组中的每一项，都优先按 `attachmentId` 匹配，
   也接受文件名、draftId 或 1-based 图片序号；都不传时取最新；
3. 多图模式会把解析出的多张图片放入**同一次** OpenAI-compatible 请求的
   `content` 数组中，让视觉模型一起理解、对比或推理；
4. `ctx.attachments.readImage(ref)` 读回每张图的 bytes；
5. 调用同一视觉 API 配置生成英文描述；`prompt` 参数非空时以其替换
   `vision.prompt`（长度截断至 `STR_LIMIT`），并在 vision 日志中记录
   `customPrompt: true` + 截断后的 prompt（不超过 512 字符）；
6. 返回结构化值，由 `output.render` 转为文本块。

工具描述（英文，模型可见）要点：

- 本工具只覆盖**用户通过本插件粘贴/上传**的图片；
- 自动发送时已注入过基础描述，本工具用于模型需要更详细、局部或重新观察时；
- 不传 `imageId` / `imageIds` 即看最近一张；
- 多图时插件上下文会写出 `attachmentId`，并提示使用对应的 `imageId` 调用本工具；
- 需要同时理解/对比多张图时，用 `imageIds` 数组在一次调用中传入多个 id；
- 需要指定信息时传 `prompt` 覆盖默认描述提示词；不传则使用配置的默认提示词。

---

## 8. 配置模型与持久化

文件：`$DSH_HOME/storages/dsh-plugin-vision-bridge/config.json`

```json
{
  "vision": {
    "baseUrl": "",
    "model": "",
    "apiKey": "",
    "prompt": "Describe the image in detail in English. Preserve all visible text, UI labels, code, numbers, diagrams, and spatial relationships. Do not invent details. Respond in English only.",
    "timeoutMs": 60000
  },
  "limits": {
    "maxImageBytes": 5242880,
    "maxImagesPerMessage": 20,
    "maxMessageImageBytes": 104857600,
    "maxImagePixels": 40000000
  }
}
```

规则：

- 默认限额与 harness `dsh-attachment-local` 一致。
- `baseUrl` / `model` 必填（发送时为空返回 `vision-not-configured`）。
- `apiKey` 只写：GET 永远返回 `""` + `secretSet`；POST 空串保留旧值。
- 写入用临时文件 + `rename` 原子替换；并发写串行化。
- 损坏的 config.json：log warning + 回退默认值，GET 不抛错。
- 宿主错误只返回稳定 code，人类文案在 client 侧翻译。

---

## 9. Client 设计

### 9.1 工厂与依赖

```js
window.__ModuleLoader__.load({
  id: "dsh-plugin-vision-bridge",
  factory: (require) => { … }
});
```

`inject` 建议：

```js
["slots", "locale", "sessions", "conversation", "conversationEvents"]
```

- 所有硬依赖都声明，避免 `inject: []` 时 `slots` 未挂载导致静默无 UI。
- `locale.register(NS, { zh, en })` 在单个 labeled effect 中注册；
  `zh` 为 key 源，`en` 必须 1:1。

### 9.2 上传按钮

- 注册 `conversation.input.left`（list slot，`locale: NS`）。
- 组件渲染一个图片上传小按钮 + 隐藏 `<input type="file" accept="image/png,image/jpeg,image/webp,image/gif">`。
- 选中文件后：
  1. `ctx.get("conversation").createDraftImages(files)`；
  2. 通过 `conversation.input.shell(sessionId).addImages(ids)` 加入输入机；
  3. `addImages` 返回 false 时立即 `releaseDraftImages`。
- 内置 `InputBar` 会接管缩略图、删除、粘贴、拖拽和限额提示。

### 9.3 发送包装（核心）

`apply` 内用 labeled `ctx.effect` 包装 `conversation.sendSession`：

```
original = conversation.sendSession.bind(conversation)
conversation.sendSession = async (session, text, imageIds, mode) => {
  if (imageIds.length === 0) return original(session, text, imageIds, mode)

  drafts = conversation.draftImages(imageIds)
  if (drafts.length !== imageIds.length) throw …

  payload = {
    sessionId: session.sessionId,
    text,
    images: await Promise.all(drafts.map(file => ({
      draftId: draft.id,
      mediaType: file.type,
      data: bytesToBase64(await file.arrayBuffer()),
      name: file.name
    })))
  }

  prepared = await POST /dsh-plugin-vision-bridge/prepare
  if (!prepared.ok) throw new Error(prepared.error.code + …)

  result = await session.prompt([{ type: "text", text: prepared.text }], mode)
  if (!result.ok) throw new Error(result.error.code + …)

  conversation.releaseDraftImages(drafts)
}
dispose 时恢复 original
```

要点：

- 成功才释放草稿；任何失败都 throw，让内置 `InputHub.sink` 的 catch 恢复
  `imageIds` 和文本。
- 纯文本发送走原方法，零开销。
- `mode`（`queue` / `steer`）原样透传。
- `bytesToBase64` 分块 `btoa`，与内置序列化一致。
- HMR：插件 fiber 销毁时恢复 `original`，不永久 patch 服务对象。

### 9.4 图片展示节点

- `ctx.conversationEvents.register(definition)`：

```js
{
  kind: "vision-image",
  target: "chat",
  match: (event) => event.type === "vision/image" ? { id: String(event.seq), role: "start" } : null,
  start: (context, match) => ({
    seq: match.event.seq,
    time: match.event.time,
    images: match.event.data.images
  }),
  update: (context) => context.state,
  buildViewNode: (context) => context.state && { … chat view node … }
}
```

- 注册 `conversation.chat.node` 的 `key: "vision-image"` 渲染器；
  组件接收标准 `loadImage(attachment)` prop，渲染每张图缩略图 + 名称。
- 点击可复用内置预览或简单放大；v1 先做缩略图 + 点击开大图。
- 该节点显示原图，但**不携带用户自定义文字**；描述文字显示在随后的
  context 消息气泡中。

### 9.5 设置页

- 注册 `settings.section`：`id: "dsh-plugin-vision-bridge"`，`order: 80`，
  `locale: NS`，label `t("nav")`。
- 字段：
  - Base URL、Model；
  - API Key（`type=password`，留空 = 保持不变，另有“清除 Key”按钮）；
  - Prompt 模板（textarea）；
  - 限额：单张 MB、总 MB、张数、像素；
  - “查看日志”入口：打开视觉 API 调用日志弹窗，展示最近调用记录（成功/失败、耗时、模型、Base URL、错误信息）。
  - Save / Reset。
- 日志以 JSONL 追加写入 `$DSH_HOME/storages/dsh-plugin-vision-bridge/vision-logs.jsonl`，
  通过 `GET /dsh-plugin-vision-bridge/logs` 读取（最新在前，最多返回 500 条）；不记录 API Key 或图片内容。
- 样式只使用 `--dsw-alias-*` 变量；保存按钮、输入框、边框、错误文字都按
  `dsh-plugin-notify` 已验证的主题写法。
- 所有字符串走 `t()`；slot entry 设置 `locale: NS`。

---

## 10. 错误与失败语义

| 阶段 | 行为 |
| --- | --- |
| 选择图片时不支持的类型/超限 | 内置 InputBar 或上传按钮给出本地化提示，不进入发送 |
| prepare 校验失败 | 4xx；client throw；InputHub 恢复草稿 |
| 视觉 API 失败/超时 | 不追加任何事件；client throw；草稿恢复 |
| prepare 成功但后续 `session.prompt` 失败 | 图片/描述消息已落历史；草稿恢复；用户重试时 `draftId` 幂等去重，不重复追加 |
| 重试且幂等命中 | 跳过视觉 API 和事件追加，直接复用已有 attachment/description |
| `describe_image` 找不到图片 | 工具失败（`isError`），模型可继续 |
| config 损坏 | 宿主回退默认值，GET 不抛错；发送报 `vision-not-configured` |

---

## 11. 风险与备选

| 风险 | 等级 | 缓解 |
| --- | --- | --- |
| 包装 `conversation.sendSession` 依赖 client service 方法名/行为 | 高 | 只在本地测试版本使用；effect dispose 恢复原方法；后续若 harness 提供正式 input-resolver seam 就迁移 |
| 自定义 `vision/image` 事件属于私有扩展事件 | 中 | 事件名带插件语义；不影响 surface 推导；客户端只由本插件渲染 |
| `data.message` 包装是为了 `readAttachment` 授权扫描，属隐含契约 | 中 | 增加 host 单测断言 `imageInEvent` 能发现该 ref；实现时如授权失败，改为插件自建 `/image/:id` 鉴权路由 |
| image-only 消息最终 text 为空字符串 | 中 | 宿主 schema 允许空 text；若 DeepSeek API 拒绝空 content，fallback 为 `"Image attached."` 并写测试锁定 |
| 视觉 API 费用与响应质量 | 中 | 默认限额沿用 harness；描述模板可配；每张图独立描述，不合并 |
| API key 明文存 config.json | 低 | 与 `dsh-plugin-notify` 相同；接口只写脱敏；不写入日志 |

---

## 12. 测试矩阵（评审后实现时执行）

### 12.1 host 单测（`node --test`）

- config normalize / redact / mergeSecret / clearSecret。
- prepare：
  - 成功：保存 attachment、追加 `vision/image` + context `user/message`；
  - 同 `draftId` 重试不重复追加；
  - 每类限额/格式/base64 错误返回对应 code；
  - 视觉 API 失败时零事件追加；
  - `ctx.sessions.get` 缺失返回 `invalid-session`。
- `describe_image`：指定 id / 最新 / 找不到；自定义 `prompt` 覆盖与空 prompt 回退默认。
- 视觉 API 成功 JSON、非 2xx、超时、空 content 的解析。
- 路由方法分发：错误 method 返回 405。

### 12.2 静态检查

- `node --check lib/index.js lib/client.js`。
- `python3 -m json.tool package.json`。
- DICT zh/en key 集合相等。
- client factory `id` === package name === host `name`。

### 12.3 实机验证

- `dsh plugin --profile web add "link:/abs/path/dsh-plugin-vision-bridge"` +
  `cordis.patch.yml` insert + 重启 `dsh web`。
- `curl -s http://127.0.0.1:3080/plugins/dsh-plugin-vision-bridge/client.js | head -c 60`
  输出 `window.__ModuleLoader__.load({`。
- 配置真实 OpenAI 兼容视觉端点后：
  - 粘贴截图发送；
  - 检查历史中出现图片消息 + context 描述 + 纯文本用户消息；
  - DeepSeek 回复引用图片内容。
- 视觉 API 故意配错：发送失败，草稿图片和文本恢复。
- `describe_image`：让模型回答“重新详细描述最近一张图”，观察工具调用与结果。

### 12.4 浏览器无头验证（Chrome CDP）

- 上传按钮 DOM 存在、点击触发 file input。
- 图片节点渲染、context 消息渲染。
- 设置页保存/读回/清除 Key。
- **双语探针**：Settings → General → Language 切 English / 中文，
  插件 nav、按钮、提示实时变化且无 reload。
- **明暗主题探针**：提取 CSS 后分别在有无 `data-ds-dark-theme` 下读取
  `getComputedStyle`，断言按钮/输入框/卡片跟随主题 token。

---

## 13. 文档与发布（本地先不动）

开发完成且用户确认发布后，再执行：

1. 双语文档：默认中文 `README.md` + `README-en.md`，顶部互链。
2. 安装/更新/卸载章节使用 `dsh-plugin-peak-pricing` 模板并固定
   `#v1.0.0`。
3. `repository` / `bugs` / `homepage` / `keywords` / `LICENSE` / `.gitignore`。
4. 版本与 README pin 同步 bump。
5. 发布时必须：`git tag v1.0.0` **且** 创建 GitHub Release（中英双语 release notes）。
6. GitHub topics 与 npm keywords 对齐，包含 `dsh-plugin`、`deepseek-harness` 等。

---

## 14. 待用户确认的问题

1. §5.4 中 `max_tokens: 1024` 是否接受；若否，是否提升为配置项？
2. §6.3 中 image-only 发送时最终用户消息为空文本，可接受吗？
3. 设置页是否需要“测试连接”按钮？（当前方案未包含）
4. 点击历史图片的交互：v1 只做缩略图 + 点击开大图，是否足够？
