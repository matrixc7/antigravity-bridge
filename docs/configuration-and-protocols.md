# 配置文件全字段与四协议详解

本文档完整拆解 `~/.config/antigravity-bridge/config.json` 的每一个字段、校验规则、热读机制，以及四种原生协议适配器（`responses`、`chat`、`anthropic`、`gemini`）在请求转换、缓存优化、思考签名保活与用量统计方面的实现细节。

---

## 1. 配置文件路径与热读机制

- **默认路径**：`~/.config/antigravity-bridge/config.json`（优先读取环境变量 `AGY_BRIDGE_CONFIG`，其次读取 `$XDG_CONFIG_HOME/antigravity-bridge/config.json`）。
- **权限建议**：由 `antigravity-bridge init` 生成的目录为 `0700`、文件为 `0600`。建议避免将明文密钥写入配置，改用 `"env:ENV_NAME"` 引用。
- **热读机制**：
  - `serve` 在启动时执行严格校验，若配置文件不存在或存在语法/字段错误会立即报错退出。
  - 运行期间，每当 Antigravity 发出 `/v1internal:fetchAvailableModels` 或 `/v1internal:listExperiments` 请求时，代理都会重新读取并校验磁盘上的 `config.json`。
  - 修改模型、档位、角色或上下文参数后，无需重启 `antigravity-bridge serve`，只需重启 Antigravity 让客户端重新拉取目录与实验列表即可生效。
  - 若你在编辑保存中途产生了临时 JSON 语法错误，热读会将错误信息输出到标准错误并继续沿用上一份有效配置，不会中断正在进行的对话请求。

---

## 2. `config.json` 全字段参考

### 2.1 顶层字段

| 字段 | 类型 | 必填 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| `listen` | `string` | 否 | `"127.0.0.1:18425"` | 本地监听地址，格式为 `host:port`（IPv6 为 `[::1]:18425`）。为防止局域网未授权访问，严格仅允许 `127.0.0.1`、`localhost` 或 `::1` 等回环地址。 |
| `upstreamCloudEndpoint` | `string` | 否 | `"https://daily-cloudcode-pa.googleapis.com"` | Google Cloud Code 上游源站 Origin（仅允许 `https:` 或本地测试用的回环 `http:`，不得包含路径、查询参数或凭据）。 |
| `upstreamProxy` | `string` | 否 | 未设置（读取环境） | 上游 HTTP/HTTPS 代理地址（如 `"http://127.0.0.1:7890"`，支持 `http://user:pass@host:port` 认证）。未设置或留空时自动读取环境变量 `HTTPS_PROXY` / `https_proxy`；设为 `"direct"` 或 `"none"` 时显式强制直连并忽略环境变量。 |
| `diagnostics` | `boolean` | 否 | `true` | 是否写入脱敏诊断统计与前缀漂移日志至 `~/.local/share/antigravity-bridge/`（仅记录结构哈希与 Token 统计，绝不记录正文或凭据）。 |
| `enableOrchestratorSelection` | `boolean` | 否 | `true` | 改写 `/v1internal:listExperiments` 时，若配置了至少一个含 `orchestrator` 或 `executor` 角色的外部模型，是否确保 `enable-orchestrator-model-selection` 实验标志为 `true`。 |
| `providers` | `object` | 是 | 无 | 供应商字典，键为自定义供应商别名（如 `"magpie"`、`"openai-main"`），值见下文 2.2 节。 |
| `models` | `array` | 是 | 无 | 模型定义列表，每项配置见下文 2.3 节。 |

### 2.2 `providers.<name>` 供应商字段

| 字段 | 类型 | 必填 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| `baseUrl` | `string` | 是 | 无 | 上游服务根地址。仅允许 `https:` 或回环 `http:`（`127.0.0.1`、`localhost`、`[::1]`），不得包含内嵌凭据、查询字符串或 `#` 片段。无论结尾是否带有 `/v1` 或 `/v1beta`，适配器均会自动规整，不会拼出重复路径。 |
| `apiKey` | `string` | 否 | 无 | 鉴权密钥。可填写 `"env:环境变量名"`（请求发出时再动态读取环境变量，避免明文落盘）或明文字符串；对于本地免鉴权网关（如 Magpie）可直接省略。 |
| `authMode` | `string` | 否 | `"auto"` | 鉴权头发送方式，可选值为 `"auto"`、`"bearer"`、`"x-api-key"`、`"x-goog-api-key"`。在 `"auto"` 模式下：`responses` 与 `chat` 默认发送 `Authorization: Bearer <key>`，`anthropic` 默认发送 `x-api-key: <key>`，`gemini` 默认发送 `x-goog-api-key: <key>`。若某些 Anthropic 或 Gemini 中转网关要求使用 Bearer 令牌，可在此显式设为 `"bearer"`。 |
| `headers` | `object` | 否 | `{}` | 附加到每次上游请求的自定义 HTTP 请求头字典（键值均为字符串）。拒绝包含回车换行控制字符的值，且不允许覆写 `Host`、`Content-Length`、`Transfer-Encoding` 等逐跳/分帧请求头。 |
| `promptStability` | `boolean` | 否 | `responses` 默认 `true` | 供应商级别的 `PromptStability` 默认开关，可被单个模型的 `promptStability` 字段覆盖。 |

### 2.3 `models[]` 模型字段

| 字段 | 类型 | 必填 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `string` | 是 | 无 | 模型内部短标识，仅允许小写字母、数字、`.`、`_`、`-`（最长 64 字符），在 `models` 内全局唯一。桥接层会将其拼接为 `agy-ext-<id>`（有档位时为 `agy-ext-<id>-<effort>`），并校验所有展开后的变体 ID 不互相冲突。 |
| `label` | `string` | 是 | 无 | 在 Antigravity 模型选择器中展示的分组名称，必须全局唯一（前端 `Y8b()` 遇到重名分组会导致分组索引失效，因此加载时会强制校验唯一性）。多档位模型会自动展示为 `<label> (<Title>)`。 |
| `provider` | `string` | 是 | 无 | 引用的供应商名称，必须已在 `providers` 中定义。 |
| `model` | `string` | 是 | 无 | 发往上游接口的真实模型 ID，支持包含 `/`（例如 `"google-vertex/gemini-2.5-pro"` 或 `"openai/gpt-5.4"`）。 |
| `protocol` | `string` | 是 | 无 | 原生调用协议，必须为 `"responses"`、`"chat"`、`"anthropic"`、`"gemini"` 四者之一。 |
| `contextTokens` | `integer` | 是 | 无 | 模型真实物理上下文窗口大小（单位：Token，范围 `1024..20000000`，例如 `922000`、`1048576`、`200000`）。详见下文第 4 节预算公式说明。 |
| `maxOutputTokens` | `integer` | 是 | 无 | 模型最大输出 Token 数，必须为正整数且严格小于 `contextTokens`（例如 `128000`、`65536`、`32768`）。 |
| `supportsImages` | `boolean` | 否 | `false` | 声明模型是否支持图片附件输入。开启后前端允许粘贴或附带图片，适配器会将其转换为各协议对应的多模态图片块。 |
| `efforts` | `string[]` | 否 | `[]` | 推理/思考强度档位列表（如 `["low", "medium", "high"]` 或 `["none", "low", "medium", "high", "xhigh", "max", "ultra"]`）。留空或省略时注册为单个无档位模型；非空时按分组注册并展示档位下拉选择。 |
| `roles` | `string[]` | 否 | `["orchestrator", "executor"]` | Orchestrator 角色白名单。可选元素为 `"orchestrator"`（规划者）和 `"executor"`（执行者）；设为空数组 `[]` 表示仅用于普通对话而不出现在角色选择器中。 |
| `parallelToolCalls` | `boolean` | 否 | `false` | 是否允许上游在单轮返回多个并发工具调用。由于 `language_server` 可能丢弃工具调用 ID，保持默认的 `false` 可避免并发结果乱序错配。 |
| `promptStability` | `boolean` | 否 | `responses` 为 `true` | 是否为该模型启用 `PromptStability` 缓存稳定层（仅对 `responses` 协议生效）。 |
| `sendReasoningHistory` | `boolean` | 否 | `true` | 是否在多轮历史中向 `chat` 协议上游回传 `reasoning_content`（仅对 `chat` 协议生效；若某兼容中转网关拒绝历史消息带 `reasoning_content`，可设为 `false`）。 |
| `thinkingBudgets` | `object` | 否 | 内置映射 | 可选字典，用于自定义每个档位对应的思考 Token 预算（键为档位名，值为非负整数，如 `{ "low": 4096, "high": 24576 }`）。对 `anthropic` 映射为 `thinking.budget_tokens`，对 `gemini` 映射为 `generationConfig.thinkingConfig.thinkingBudget`。 |

### 2.4 完整脱敏配置示例

```json
{
  "listen": "127.0.0.1:18425",
  "upstreamCloudEndpoint": "https://daily-cloudcode-pa.googleapis.com",
  "diagnostics": true,
  "enableOrchestratorSelection": true,
  "providers": {
    "magpie": {
      "baseUrl": "http://127.0.0.1:3425"
    },
    "openai-direct": {
      "baseUrl": "https://api.example.com",
      "apiKey": "env:OPENAI_API_KEY",
      "promptStability": true,
      "headers": {
        "X-Client-Name": "antigravity-bridge"
      }
    },
    "anthropic-relay": {
      "baseUrl": "https://anthropic.example.com",
      "apiKey": "env:ANTHROPIC_API_KEY",
      "authMode": "x-api-key"
    }
  },
  "models": [
    {
      "id": "gpt-5.4",
      "label": "GPT-5.4 · Magpie",
      "provider": "magpie",
      "model": "gpt-5.4",
      "protocol": "responses",
      "contextTokens": 922000,
      "maxOutputTokens": 128000,
      "supportsImages": true,
      "efforts": ["low", "medium", "high", "ultra"],
      "roles": ["orchestrator", "executor"],
      "parallelToolCalls": false,
      "promptStability": true
    },
    {
      "id": "deepseek-r1",
      "label": "DeepSeek Reasoner · Magpie",
      "provider": "magpie",
      "model": "deepseek-reasoner",
      "protocol": "chat",
      "contextTokens": 128000,
      "maxOutputTokens": 32768,
      "supportsImages": false,
      "efforts": [],
      "roles": ["executor"],
      "sendReasoningHistory": true
    },
    {
      "id": "claude-sonnet",
      "label": "Claude Sonnet · Relay",
      "provider": "anthropic-relay",
      "model": "claude-sonnet-4-6",
      "protocol": "anthropic",
      "contextTokens": 200000,
      "maxOutputTokens": 32768,
      "supportsImages": true,
      "efforts": ["low", "medium", "high"],
      "roles": ["orchestrator", "executor"]
    },
    {
      "id": "gemini-vertex",
      "label": "Gemini Vertex · Magpie",
      "provider": "magpie",
      "model": "google-vertex/gemini-2.5-pro",
      "protocol": "gemini",
      "contextTokens": 1048576,
      "maxOutputTokens": 65536,
      "supportsImages": true,
      "efforts": ["low", "high"],
      "thinkingBudgets": { "low": 4096, "high": 24576 },
      "roles": ["orchestrator", "executor"]
    }
  ]
}
```

---

## 3. 四协议原生适配器与优化细节

### 3.1 通用协议清洗（`src/wire.mjs` 与 `src/signatures.mjs`）

- **工具结果队列配对**：Antigravity `language_server` 常将 `functionResponse` 放在 `role: "model"` 消息中，且有时丢弃 `call.id`。桥接层不按 `role` 过滤，统一维护待回执队列（有 `id` 精确匹配 `id`，无 `id` 按 `name` 先进先出匹配），并保留工具返回中附带的多模态图片块。
- **JSON Schema 清洗**：将 Gemini 大写 `type`（如 `"OBJECT"`、`"STRING"`）递归转为标准小写，并将字符串编码的 `minItems`、`maxItems`、`minLength`、`maxLength`、`minProperties`、`maxProperties` 转为整数。
- **跨模型推理签名隔离**：所有外发至 `language_server` 的非占位 `thoughtSignature` 均被替换为 Google 文档约定的 `skip_thought_signature_validator`，真实签名按 `protocol:provider:model` 作用域保存在进程内 LRU 表中（上限 5000 条），不写入磁盘，避免助手正文与工具参数经由回放封包落盘。若启动时检测到旧版遗留的 `~/.local/share/antigravity-bridge/signatures.json`，桥接层会读入内存后立即以空表原子重写（`0600`），此后不再落盘。进程重启后不可用的历史签名按各协议既有降级路径处理（Responses 回落为无加密推理与合成工具 ID、Anthropic 在活跃工具链缺签名时自动省略思考、Gemini 保持 `skip_thought_signature_validator`），不宣称跨重启等价。
- **瞬态重试与防重复计费**：仅在尚未收到任何 HTTP 响应前的底层网络错误（如 `ECONNRESET`、`ETIMEDOUT`）执行最多 3 次指数退避重试（1s / 2s / 4s）；拒绝 HTTP 重定向；一旦上游返回非 2xx 状态码，绝不重试并向 `language_server` 返回非重试状态码 `400`，避免客户端重复发单造成二次计费；若响应头已发出后发生流中断或上游未送生成终态，同样绝不重试，直接中止下游流并将本次状态记为 `stream-error`。

### 3.2 `responses`（OpenAI Responses 原生协议）

- 端点：`POST <baseUrl>/v1/responses`。
- 关键参数：`store: false`、`stream: true`、`parallel_tool_calls`（默认 `false`）、`include: ["reasoning.encrypted_content"]`、`prompt_cache_key`、以及按会话派生的 `session-id` 请求头。
- 推理配置：当档位不为 `none` 时发送 `reasoning: { effort, summary: "auto" }`，将 `response.reasoning_summary_text.delta` 映射为前端可折叠的思考流；加密推理块与关联消息前缀经进程内 `SignatureStore` 隔离后在同进程下一轮原样回放。
- `PromptStability` 缓存防击穿：
  - Antigravity 在 Plan 模式与 Execute 模式之间切换时会增删个别工具并微调系统提示词段落，容易击穿前缀缓存。
  - 开启 `promptStability` 后，桥接层为每个模型持久化维护按首次出现顺序排列的工具超集（14 天 TTL），并通过 `tool_choice: { type: "allowed_tools", ... }` 限定本轮实际可调用的子集。
  - 同时固定同一会话的首版系统提示词，当后续段落变更比例不超过 50% 时，仅在 `input` 尾部追加一条 `developer` 增量更新消息，使长对话前缀持续命中缓存。

### 3.3 `chat`（OpenAI Chat Completions 原生协议）

- 端点：`POST <baseUrl>/v1/chat/completions`。
- 关键参数：`stream: true`、`stream_options: { include_usage: true }`、按需传入 `reasoning_effort` 与 `parallel_tool_calls`。
- 思考流解析：实时读取 `delta.reasoning_content ?? delta.reasoning` 并映射为 `thought: true` 分片；多轮历史中受 `sendReasoningHistory` 控制是否附带 `reasoning_content`。
- 用量统计：解析 `usage.prompt_tokens`、`usage.completion_tokens` 以及 `usage.prompt_tokens_details.cached_tokens`（兼容 DeepSeek 的 `usage.prompt_cache_hit_tokens`）。

### 3.4 `anthropic`（Anthropic Messages 原生协议）

- 端点：`POST <baseUrl>/v1/messages`，自动附加 `anthropic-version: 2023-06-01` 与对应鉴权头。
- 三段式提示缓存：自动在 `system` 最后一块、`tools` 最后一项以及 `messages` 历史末尾最后一个可缓存非思考内容块上写入 `cache_control: { type: "ephemeral" }`。
- 扩展思考与签名回放：
  - 按 `effort`（或 `thinkingBudgets`）配置 `thinking: { type: "enabled", budget_tokens }`，并自动确保 `max_tokens > budget_tokens` 且关闭不兼容的 `temperature`/`top_p`。
  - 当请求强制要求调用工具（`tool_choice: { type: "any" }`），或在未结束的工具调用循环中从非 Anthropic 模型切入且活跃工具调用链中任意一轮 `tool_use` 缺少 Anthropic 思考签名时，适配器会仅对该次续调自动省略 `thinking`，待新一轮用户对话开始后自动恢复思考，避免触发 Anthropic 严格校验 `400` 错误。
  - 流式输出 `thinking_delta`，并在结束时保存带 `signature` 的 `thinking` 块与 `redacted_thinking` 块；下一轮自动还原于对应 `assistant` 消息头部，无签名的思考文本不会被非法回传。
- 用量口径合并：合并 `message_start` 与 `message_delta` 的用量字段，向引擎上报 `promptTokenCount = input_tokens + cache_read_input_tokens + cache_creation_input_tokens` 与 `cachedContentTokenCount = cache_read_input_tokens`，与 `language_server` 内部差值计算及 `antigravity-uipatch` 遥测面板完全对齐。

### 3.5 `gemini`（Gemini `/v1beta` 原生透传协议）

- 端点：`POST <baseUrl>/v1beta/models/<model>:streamGenerateContent?alt=sse`，对模型名按 `/` 分段编码，原生支持 `google-vertex/gemini-*` 等带斜杠的模型路径。
- 零翻译透传：剥离 Cloud Code 外层信封与非标准 `sessionId`，按需生成 `generationConfig.thinkingConfig`（避免同时发送 `thinkingLevel` 与 `thinkingBudget`），流式响应经 `SignatureStore` 隔离后直接回传。
- 跨模型兼容：在同会话从官方 Google 模型或其他第三方模型切入外部 Gemini 时，自动把外来签名替换为 `skip_thought_signature_validator`，避免上游拒绝校验。

---

## 4. 上下文预算公式与 Orchestrator 角色注入

- **上下文窗口填法（避免虚增）**
  - 本工具在注入 `/v1internal:fetchAvailableModels` 时直接写入配置中的真实物理值：`maxTokens = contextTokens`、`maxOutputTokens = maxOutputTokens`。
  - 当本机同时启用 `antigravity-context-unlock` 时，引擎按 `MaxTokenLimit = MaxTokens - MaxOutputTokens` 计算可用输入预算（例如 `922000 / 128000` 得到 `794K`，`1048576 / 65536` 得到 `983K`），不会超出上游真实窗口上限。
  - 未安装 `antigravity-context-unlock` 的机器同样合法，引擎会按原厂规则自然封顶。
- **Orchestrator 角色白名单与扩展档位兼容**
  - 前端 `eX()` 仅会剥离标准后缀 `-(low|medium|high|xhigh|max)$` 后再查询 `orchestrator-model-roles` 集合。
  - 因此桥接层在改写 `/v1internal:listExperiments` 时，会自动对每个变体 ID 计算剥离标准后缀后的匹配键：
    - 标准档位（`low`/`medium`/`high`/`xhigh`/`max`）统一对应基础 ID `agy-ext-<id>`。
    - 非标准扩展档位（如 `none`、`ultra`）会自动将其完整变体 ID（`agy-ext-<id>-none`、`agy-ext-<id>-ultra`）一并写入 `orchestrators` / `executors` 数组，确保全部档位都能在规划者与执行者下拉菜单中正常显示。

---

## 5. 上游代理（`HTTPS_PROXY` / `NO_PROXY`）行为

- 本机回环地址（`127.0.0.1`、`localhost`、`::1`、`127.x.y.z`）在任何情况下均**强制直连**，绝不会经过 `HTTPS_PROXY`。
- 转发官方流量至 `https://daily-cloudcode-pa.googleapis.com` 以及访问公网第三方 `https://` 供应商时：
  - 先检查环境变量 `NO_PROXY` / `no_proxy`（支持 `*`、域名后缀匹配及可选 `:port`）。
  - 未命中排除规则时，优先使用 `config.json` 中的 `upstreamProxy`，未配置则自动读取 `HTTPS_PROXY` / `https_proxy`。
  - 通过标准 HTTP `CONNECT` 隧道（支持代理 URL 中的 Basic 认证）建立端到端 TLS 连接并严格校验目标主机名 SNI 与证书。
