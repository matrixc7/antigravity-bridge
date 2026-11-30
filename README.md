# antigravity-bridge

面向 **Antigravity 桌面端（Linux）** 的零依赖本地环回桥接代理。在完整保留 Google OAuth 官方模型、现有 `HTTPS_PROXY` 代理习惯与原生工具审批循环的前提下，将任意第三方模型通过原生四协议引入模型选择器与 Orchestrator（规划者 / 执行者）。

---

## 核心特性

- **零外部依赖、纯标准库实现**：仅需 Node.js `>= 22.12`，无需安装 `npm` 运行时或构建依赖。
- **配置驱动与实时热读**：完全由 `~/.config/antigravity-bridge/config.json` 静态声明模型列表，不做上游 `/v1/models` 自动发现，避免非聊天模型污染。每次收到 `/v1internal:fetchAvailableModels` 或 `/v1internal:listExperiments` 时自动热读配置，修改模型配置后仅需重启 Antigravity，无需重启 `bridge` 进程。
- **四协议原生直通**：按每个模型声明的 `protocol` 直接调用对应原生接口，避免二次协议转译：
  - `responses`：调用 `POST <baseUrl>/v1/responses`，支持加密推理回放（`reasoning.encrypted_content`）、推理摘要流式输出、`prompt_cache_key`、`session-id` 与 `PromptStability`（工具超集 + `allowed_tools` + 尾部 `developer` 增量更新）。
  - `chat`：调用 `POST <baseUrl>/v1/chat/completions`，支持 `stream_options.include_usage`、`reasoning_effort`、`reasoning_content` / `reasoning` 思考流及历史思考回传开关。
  - `anthropic`：调用 `POST <baseUrl>/v1/messages`，自动在 `system` 末块、`tools` 末项与历史末尾设置 `cache_control: { type: "ephemeral" }` 缓存断点，保活 `thinking` 与 `signature` 签名，并将 `input_tokens + cache_read_input_tokens + cache_creation_input_tokens` 求和为完整输入用量口径。
  - `gemini`：调用 `POST <baseUrl>/v1beta/models/<model>:streamGenerateContent?alt=sse`，支持模型名含 `/`（如 `google-vertex/gemini-2.5-pro`），端到端透传并保留跨模型签名隔离。
- **保留官方流量与代理习惯**：不劫持 `HTTPS_PROXY`，不引入自签 CA 或 TLS MITM。转发官方流量与公网外部模型时显式通过 `HTTPS_PROXY` / `NO_PROXY` 建立 HTTP `CONNECT` 隧道，本机回环地址始终直连。
- **三工具正交共存**：自带独立的尾部追加式 `app.asar` 补丁器，仅修改 `dist/lsDefaults.js` 1 行惰性环境变量读取；未设 `AGY_CLOUD_CODE_ENDPOINT` 时行为与原厂完全一致。不触碰 `language_server` 二进制，也不改动 `dist/languageServer.js`，可独立使用或与 `antigravity-uipatch`、`antigravity-context-unlock` 零代码改动叠层共存。

---

## 运行要求

- **操作系统**：Linux x86-64（已验证 Arch Linux + Antigravity `2.36.0-1`）。
- **运行环境**：Node.js `>= 22.12`（零第三方依赖）。
- **独立性**：未安装 `antigravity-uipatch` 或 `antigravity-context-unlock` 的机器均可直接独立使用。

---

## 快速开始

```bash
cd ~/antigravity-bridge

# 1. 只读自检（校验本机 app.asar 完整性、dist/lsDefaults.js 锚点与 V8 语法，零写入）
node bin/antigravity-bridge.mjs self-test

# 2. 生成配置模板（权限 0600），按需编辑供应商与模型列表
node bin/antigravity-bridge.mjs init

# 3. 测试已配置的外部模型连通性与四协议输出
node bin/antigravity-bridge.mjs probe

# 4. 为 app.asar 安装惰性端点钩子（若本机已安装 antigravity-uipatch，请先参阅入门手册中的叠层顺序）
sudo node bin/antigravity-bridge.mjs patch --user "$USER"

# 5. 验证安装与配置状态
node bin/antigravity-bridge.mjs verify

# 6. 启动本地环回代理（默认监听 127.0.0.1:18425）
node bin/antigravity-bridge.mjs serve
```

在另一个终端中通过环境变量启动 Antigravity 即可启用桥接（不传该变量则按原厂默认直连 Google）：

```bash
AGY_CLOUD_CODE_ENDPOINT="http://127.0.0.1:18425" antigravity
```

---

## 升级维护与卸载还原

- **软件包升级后同步**：
  ```bash
  sudo node ~/antigravity-bridge/bin/antigravity-bridge.mjs sync --user "$USER"
  ```
- **可选：配置 Arch Pacman 自动同步 Hook**：可使用 `98-antigravity-bridge.hook`（编号 `98` 排在 `99-antigravity-uipatch.hook` 之前），详见 [《零基础安装、常驻与共存指南》](docs/getting-started.md)。
- **卸载还原**：
  ```bash
  # 若本机叠加了 antigravity-uipatch，请先还原 antigravity-uipatch，再执行本命令
  sudo node ~/antigravity-bridge/bin/antigravity-bridge.mjs restore --user "$USER"
  ```

---

## 文档导航

面向零基础读者的完整配置字段、常驻部署、多工具协同与架构排错手册均位于 `docs/` 目录：

| 文档 | 内容概要 |
| :--- | :--- |
| [《零基础安装、常驻与共存指南》](docs/getting-started.md) | 从零安装、配置、启动方式（终端 / `.desktop` / `systemd --user` / 无 `systemd` 容器方案），以及与 `antigravity-uipatch`、`antigravity-context-unlock` 的叠加安装、Pacman Hook 协同与逆序卸载步骤 |
| [《配置文件全字段与四协议详解》](docs/configuration-and-protocols.md) | `config.json` 全部顶层、供应商与模型字段拆解、环境变量密钥引用、`HTTPS_PROXY` 隧道策略、四协议原生实现细节、上下文预算公式与 Orchestrator 角色注入规则 |
| [《CLI 命令参考、安全机制与架构排错》](docs/cli-and-architecture.md) | 全部子命令与选项、退出码契约、尾部追加式 ASAR 补丁与 Root 审计机制、脱敏诊断日志解读、离线测试运行方式与常见问题排查 |
