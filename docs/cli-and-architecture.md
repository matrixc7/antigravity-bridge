# CLI 命令参考、安全机制与架构排错

本文档提供 `antigravity-bridge` 全部 CLI 子命令与选项参考、退出码说明、`app.asar` 尾部追加补丁与安全审计机制、脱敏诊断日志格式以及常见排错方法。

---

## 1. CLI 子命令总览

统一入口为 `bin/antigravity-bridge.mjs`（可通过 `node bin/antigravity-bridge.mjs <command>` 或直接执行）。

| 子命令 | 别名 | 作用 | 是否修改系统文件 |
| :--- | :--- | :--- | :--- |
| `serve` | 无 | 启动本地环回代理服务（默认 `127.0.0.1:18425`），热读 `config.json` | 否（仅写入 `~/.local/share/antigravity-bridge/`） |
| `init` | 无 | 生成脱敏模板 `config.json`（权限 `0600`） | 否（仅写入用户配置目录） |
| `probe` | 无 | 通过四路原生适配器直接探测配置中模型的连通性与输出 | 否 |
| `self-test` | 无 | 只读校验 `app.asar` 零替换恒等性、`dist/lsDefaults.js` 锚点与 V8 语法 | 否（严格只读） |
| `patch` | `install` | 备份原厂 `app.asar` 并以尾部追加方式写入 1 行端点钩子 | 是（`/opt/Antigravity/resources/app.asar`） |
| `sync` | 无 | 软件包升级后的幂等同步命令（供 Pacman Hook 或手动升级后调用） | 是（仅在未挂钩时刷新备份并重注） |
| `verify` | `status` | 条目级健康校验（兼容叠层 `antigravity-uipatch`）并附带校验 `config.json` | 否（严格只读） |
| `restore` | `uninstall` | 校验配对备份后原子还原 `app.asar` | 是 |
| `pacman-hook` | 无 | 输出或经 Root 安全链审计后写入 `98-antigravity-bridge.hook` | 仅在使用 `--write` 时 |

### 1.1 全部命令行选项

- **通用与服务运行选项**
  - `--config <path>`：指定 `config.json` 路径（默认 `~/.config/antigravity-bridge/config.json`，也可通过 `AGY_BRIDGE_CONFIG` 设置）。
  - `--data-dir <path>`：指定运行数据与诊断目录（默认 `~/.local/share/antigravity-bridge`，也可通过 `AGY_BRIDGE_DATA_DIR` 设置）。
  - `--listen <host:port>`：临时覆盖 `serve` 监听地址（仍强制校验为回环地址）。
  - `-h, --help`：打印帮助信息。
  - `-v, --version`：打印版本号。
- **探测选项（`probe`）**
  - `--model <id>`：仅探测指定模型（支持填写 `id`、`agy-ext-<id>` 或带档位的完整变体 ID；不指定则探测每个模型的首个变体）。
  - `--tool-test`：在探测请求中附带一个 `echo_ping` 函数工具声明，验证上游工具 schema 兼容性与工具调用解析。
  - `--timeout <ms>`：单个模型探测超时时间，单位毫秒（默认 `30000`，最小 `1000`）。
- **ASAR 补丁与 Hook 选项（`self-test` / `patch` / `sync` / `verify` / `restore` / `pacman-hook`）**
  - `--install-dir <path>`：指定 Antigravity 安装目录（默认 `/opt/Antigravity`，也可通过 `AGY_INSTALL_DIR` 设置）。
  - `--backup-dir <path>`：自定义 `app.asar` 备份目录（默认 `~/.local/share/antigravity-bridge/backup`）。
  - `--user <username>`：在 `sudo` / `root` 下执行时指定目标非 root 桌面用户名（也可通过 `AGY_TARGET_USER` 设置）。以 `root`（UID `0`）运行且未显式传入时，会自动回落读取非 root 的 `SUDO_USER`；若仍无法解析到非 root 目标用户（例如纯 `root` 会话或 `SUDO_USER=root`，即使 `HOME` 并非 `/root`），则直接拒绝执行，防止以 `root:root` 创建 `0700` 备份目录导致桌面用户无法访问。同时拒绝解析为 UID `0` 的任何账号名或数字 ID。
  - `--script-path <path>`：`pacman-hook` 写入 `Exec=` 时使用的绝对脚本路径（默认 `/usr/local/lib/antigravity-bridge/bin/antigravity-bridge.mjs`）。
  - `--write <path>`：将生成的 Pacman Hook 经 Root 权限链审计后原子写入目标文件。
  - `--dry-run`：零写入预演，执行对应命令的全部只读前置检查但不写入任何文件。
  - `--force`：在 `init` 中允许覆写已有 `config.json`；在 `restore` 中允许覆盖非精确配对的 `app.asar`（仅在明确知晓后果时使用）。
  - `--quiet, -q`：在 `patch` / `sync` 中静默正常输出（错误仍会输出到标准错误）。

### 1.2 退出码契约

- `0`：执行成功或健康校验全部通过。
- `1`：运行时失败、`verify` 发现不健康项、`probe` 存在失败模型或文件不可写。
- `2`：命令行参数错误、`config.json` 配置校验失败或安全审计（如非 root 路径、UID `0` 用户）拒绝执行。
- `3`：ASAR 格式损坏、锚点不唯一、V8 语法校验失败、备份损坏、并发修改或叠层逆序约束拦截。

---

## 2. 项目模块结构与数据流

```text
bin/antigravity-bridge.mjs      统一 CLI 入口
src/
├── config.mjs                  配置加载、严格校验、env:VAR 解析与热读器
├── catalog.mjs                 SlotTable (M1200..M1650)、fetchAvailableModels 与 listExperiments 注入
├── proxy.mjs                   127.0.0.1 环回 HTTP 服务、路由分发与官方流量代理转发
├── wire.mjs                    Gemini 消息/Schema 清洗、SSE 解析、瞬态重试与 HTTP CONNECT 隧道
├── signatures.mjs              跨模型推理/思考签名隔离存储（进程内 LRU，启动时清除旧落盘）
├── stability.mjs               OpenAI Responses PromptStability（工具超集 + 段落差分）
├── diagnostics.mjs             脱敏结构统计、前缀哈希漂移与缓存命中 JSONL 日志
├── asar.mjs                    尾部追加式 ASAR 补丁器、条目级校验、原子写入与 Root 审计
└── adapters/
    ├── responses.mjs           OpenAI Responses 原生适配器
    ├── chat.mjs                OpenAI Chat Completions 原生适配器
    ├── anthropic.mjs           Anthropic Messages 原生适配器
    └── gemini.mjs              Gemini /v1beta 原生透传适配器
```

请求路由总览：

1. `GET /_antigravity-bridge/health`：返回本地服务状态与已加载模型数，不发往上游。
2. `POST /v1internal:fetchAvailableModels`：热读 `config.json`，转发官方请求并在 HTTP 200 响应中注入外部模型、物理上下文窗口、分组档位与推荐排序。
3. `POST /v1internal:listExperiments`：热读 `config.json`，转发官方请求并在 HTTP 200 响应中向 `orchestrator-model-roles` 注入外部模型与非标准档位 ID。
4. `POST /v1internal:streamGenerateContent`：
   - 若请求 `model` 命中配置的外部变体（`agy-ext-*`），剥离 Cloud Code 信封与全部入站请求头，还原同作用域签名，按声明协议直接流式调用外部适配器并返回 `data: {"response": ...}\r\n\r\n`。
   - 若为官方模型，原样转发至 `upstreamCloudEndpoint`。
5. 其余所有路径：原样流式透传至 `upstreamCloudEndpoint`。

---

## 3. ASAR 补丁安全与工程边界

- **尾部追加式无损重打包**
  - 空替换映射下直接返回原缓冲区，保证 SHA-256 逐字节恒等。
  - 修改 `dist/lsDefaults.js` 时不搬动归档内任何其他文件的偏移与去重布局，也不改动 `unpacked` 与 `link` 节点，同时为新条目重新计算 4 MiB 分块 SHA-256 `integrity` 元数据。
  - 写入前强制校验目标锚点全局唯一，并用 V8 `new vm.Script()` 验证修改后的代码可无错解析。
- **原子写入与防并发竞态**
  - 写入临时文件时使用 `wx` 独占创建并执行 `fsync`、`chmod`、`chown`（root 模式下保留原归档属主与权限）、`rename` 与目录 `fsync`。
  - 落盘前再次比对 `app.asar` 的 `ino` 与 `mtimeMs`，防止与 `pacman` 升级并发写入。
- **Root 权限链审计（`pacman-hook --write`）**
  - 拒绝词法路径中任意位置的符号链接。
  - 沿物理 `realpath` 逐级向上校验所有祖先目录归属 `root:root` 且不可被组/他写（`(mode & 0o022) === 0`）。
  - 同时递归审计安装目录下同级 `src/` 与 `package.json`，确保 Hook 执行期间加载的全部模块均无法被普通用户篡改。
- **文件权限与隐私边界**
  - 本项目创建的运行状态目录、槽位表、工具超集、备份目录与诊断日志目录均以 `0700` 创建，数据文件均以 `0600` 写入；回放签名仅保留在进程内存中，不写入磁盘（启动时若存在旧版 `signatures.json`，会读入内存后以空表原子重写，此后不再落盘；重启后不可用的签名按协议既有降级路径处理，不宣称跨重启等价）。
  - `bridge-summary.json` 与 `external-calls.jsonl` 仅记录端点计数、状态码、角色骨架、段落 8 位 SHA-256 哈希与字符长度、工具名称与 8 位哈希以及 Token/缓存统计，不提取系统指令标题或标签原文，也不记录用户提示词正文、模型回复内容、工具参数、HTTP 请求头或任何凭据。

---

## 4. 离线测试与沙盒验证

所有自动化测试均在 `/tmp` 临时沙盒内执行，不触碰宿主机用户凭据目录，也不修改 `/opt/Antigravity`：

```bash
TMP_HOME=$(mktemp -d /tmp/agy-bridge-test.XXXXXX)
HOME="$TMP_HOME" XDG_CONFIG_HOME="$TMP_HOME/.config" XDG_DATA_HOME="$TMP_HOME/.local/share" \
  node --test ~/antigravity-bridge/test/*.test.mjs
rm -rf "$TMP_HOME"
```

测试套件覆盖：

- 配置校验、防回环外监听、防重名标签/变体碰撞与热读容错（`test/config.test.mjs`）。
- 槽位持久化、物理窗口注入与前端 `eX()` 扩展档位过滤仿真（`test/catalog.test.mjs`）。
- 跨模型签名隔离、进程内存储与 LRU 淘汰（`test/signatures.test.mjs`）。
- `PromptStability` 工具超集、TTL 清理与系统段落差分（`test/stability.test.mjs`）。
- Schema 清洗、无 ID 工具结果配对、多模态结果回传、SSE 拆包、瞬态重试与本地 TLS + HTTP `CONNECT` 代理隧道（`test/wire.test.mjs`）。
- 四路原生适配器请求构造、流式解析、用量汇总与加密/签名回放（`test/adapters.test.mjs`）。
- 本地端到端环回代理集成、gzip 目录重写、热读生效、官方流量 `CONNECT` 隧道转发与脱敏诊断校验（`test/proxy.test.mjs`）。
- ASAR 合成补丁、V8 惰性执行与 Root 权限链审计（`test/asar.test.mjs`）。
- 基于本机 `/opt/Antigravity/resources/app.asar` 只读副本与 `antigravity-uipatch` 的 `/tmp` 沙盒真机叠层共存及逆序还原验证（`test/asar-real-layering.test.mjs`）。
- CLI 子命令集成测试（`test/cli.test.mjs`）。

---

## 5. 常见问题排查

- **启动 Antigravity 后看不到外部模型**
  - 先确认 `antigravity-bridge serve` 正在运行，且访问 `http://127.0.0.1:18425/_antigravity-bridge/health` 返回 `"ok": true`。
  - 检查 `verify` 输出确认 `dist/lsDefaults.js` 为 `PATCHED`。
  - 确认启动 Antigravity 时确实传入了 `AGY_CLOUD_CODE_ENDPOINT="http://127.0.0.1:18425"`（在 `.desktop` 中须使用 `Exec=env AGY_CLOUD_CODE_ENDPOINT=...`）。
  - 检查 `config.json` 是否存在语法错误（查看 `serve` 终端或 `journalctl --user -u antigravity-bridge.service` 的错误输出）。
- **官方模型连不上 Google，但外部本地模型正常**
  - 检查运行 `antigravity-bridge serve` 的环境是否配置了 `HTTPS_PROXY` 或 `config.json` 中的 `upstreamProxy`。使用 `systemd --user` 常驻时，服务进程默认不会继承交互式 shell 的环境变量，需在 service 文件中显式填写 `Environment="HTTPS_PROXY=..."` 或在 `config.json` 写入 `upstreamProxy`。
- **模型能普通对话，但在 Orchestrator 规划者/执行者下拉框里找不到**
  - 检查该模型在 `config.json` 中的 `roles` 是否包含 `"orchestrator"` 与/或 `"executor"`，以及顶层 `enableOrchestratorSelection` 是否未被设为 `false`。
  - 修改后重启 Antigravity 让客户端重新拉取 `/v1internal:listExperiments`。
- **执行 `restore` 时提示先还原 `antigravity-uipatch`**
  - 这是为防止破坏叠层备份链而设置的安全保护。请先执行 `antigravity-uipatch restore`，再执行 `antigravity-bridge restore`，即可逐字节复原原厂 `app.asar`。
- **检查缓存命中率与前缀是否发生漂移**
  - 查看 `~/.local/share/antigravity-bridge/bridge-summary.json` 中 `cache.hitRate`、`systemVariants` 与 `toolVariants`，或查看 `external-calls.jsonl` 中每轮调用的 `system` / `tools` 哈希、是否触发 `systemUpdate` 以及 `cachedTokens / promptTokens` 比例。
