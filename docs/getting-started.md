# 零基础安装、常驻与共存指南

本文档面向首次接触本地代理桥接或 Electron `app.asar` 补丁的读者，按步骤说明 `antigravity-bridge` 的工作原理、完整安装配置、后台常驻运行（含 `systemd` 与无 `systemd` 容器环境）以及与 `antigravity-uipatch`、`antigravity-context-unlock` 的协同方法。

---

## 1. 先理解三个基本概念

- **环回代理（Loopback Proxy）**
  - `antigravity-bridge serve` 在本机 `127.0.0.1:18425` 启动一个仅本机可访问的 HTTP 服务。
  - Antigravity 内部的语言服务进程（`language_server`）默认把所有模型目录查询、实验开关查询与对话请求发往 `https://daily-cloudcode-pa.googleapis.com`。
  - 传入环境变量 `AGY_CLOUD_CODE_ENDPOINT="http://127.0.0.1:18425"` 后，`language_server` 会改为请求本机桥接服务：
    - 官方模型的请求原封不动转发给 Google Cloud Code（如果本机设置了 `HTTPS_PROXY`，则自动经由 HTTP `CONNECT` 隧道转发）。
    - 你在 `config.json` 中配置的第三方模型（ID 以 `agy-ext-` 开头）直接在本地路由至你指定的上游服务，请求体与 Google OAuth 凭据不会交叉泄露。
- **为什么只修补 `dist/lsDefaults.js` 的 1 行代码**
  - 原厂 `/opt/Antigravity/resources/app.asar` 在启动 `language_server` 时硬编码了 `--cloud_code_endpoint https://daily-cloudcode-pa.googleapis.com`。
  - `antigravity-bridge patch` 仅将这一参数改为优先读取环境变量 `AGY_CLOUD_CODE_ENDPOINT`，未设置或为空白时回落为原厂地址。
  - 补丁本身是惰性的：只要启动 Antigravity 时不传入 `AGY_CLOUD_CODE_ENDPOINT`，程序行为与原厂完全一致。
- **为什么不需要自动发现模型**
  - 许多中转接口的 `/v1/models` 会返回大量嵌入模型、语音模型、旧版快照或无上下文信息的条目，且缺少每个模型应走的原生协议类型与真实上下文上限。
  - 由静态配置文件 `~/.config/antigravity-bridge/config.json` 明确声明模型列表，可以保证模型选择器整洁、上下文预算准确，并精确匹配每个模型的原生协议。

---

## 2. 首次安装与配置步骤

### 2.1 检查 Node.js 版本与只读自检

确认本机已安装 Node.js `>= 22.12`：

```bash
node --version
```

进入项目目录并运行只读自检（不修改系统中的任何文件）：

```bash
cd ~/antigravity-bridge
node bin/antigravity-bridge.mjs self-test
```

预期输出包含：

- `roundtrip : SHA256 identical`（确认无修改重打包逐字节恒等）。
- `target    : dist/lsDefaults.js (PRISTINE, V8 vm.Script OK)`（确认目标锚点唯一且修补后语法通过 V8 校验）。
- `self-test passed (read-only, 0 files modified)`。

### 2.2 生成并编辑配置文件

执行 `init` 生成初始模板（目录权限自动设为 `0700`，文件权限自动设为 `0600`）：

```bash
node bin/antigravity-bridge.mjs init
```

默认路径为 `~/.config/antigravity-bridge/config.json`（若设置了 `XDG_CONFIG_HOME`，则位于 `$XDG_CONFIG_HOME/antigravity-bridge/config.json`）。

模板内置了本机 Magpie（`http://127.0.0.1:3425`）以及远程 OpenAI / Anthropic 示例供应商，覆盖 `responses`、`chat`、`anthropic`、`gemini` 四种协议。请使用编辑器按需删减或修改 `providers` 与 `models`。完整字段含义请参阅 [《配置文件全字段与四协议详解》](configuration-and-protocols.md)。

编辑完成后，建议先执行一次离线或实际探活测试：

```bash
# 测试 config.json 中全部模型
node bin/antigravity-bridge.mjs probe

# 仅测试单个模型，并附带工具调用探测
node bin/antigravity-bridge.mjs probe --model gpt-5.4 --tool-test
```

### 2.3 修补 `app.asar`

请根据本机是否已安装 `antigravity-uipatch` 选择对应步骤：

- **情况 A：本机未安装 `antigravity-uipatch`（独立安装）**
  ```bash
  # 先进行零写入预演
  node bin/antigravity-bridge.mjs patch --dry-run

  # 正式写入（若 /opt/Antigravity 归属当前用户，可省略 sudo 与 --user "$USER"）
  sudo node bin/antigravity-bridge.mjs patch --user "$USER"

  # 健康校验
  node bin/antigravity-bridge.mjs verify
  ```
- **情况 B：本机已安装 `antigravity-uipatch`（建立 `98 -> 99` 分层栈）**
  - 为确保 `antigravity-bridge` 与 `antigravity-uipatch` 的备份链条清晰、后续升级与逆序卸载均可逐字节复原原厂归档，首次叠加应按以下三步执行：
    ```bash
    # 第 1 步：先把 antigravity-uipatch 还原回原厂 app.asar
    sudo node ~/antigravity-uipatch/antigravity_uipatch.mjs restore --user "$USER"

    # 第 2 步：安装 antigravity-bridge 补丁（记录原厂 app.asar 备份，修补 dist/lsDefaults.js）
    sudo node ~/antigravity-bridge/bin/antigravity-bridge.mjs patch --user "$USER"

    # 第 3 步：重新安装 antigravity-uipatch（自动以含 bridge 补丁的归档刷新自身备份，追加修补 dist/languageServer.js）
    sudo node ~/antigravity-uipatch/antigravity_uipatch.mjs install --user "$USER"
    ```
  - 完成后分别运行双方校验，应同时返回退出码 `0`：
    ```bash
    node ~/antigravity-bridge/bin/antigravity-bridge.mjs verify
    node ~/antigravity-uipatch/antigravity_uipatch.mjs verify
    ```
  - 在叠层状态下，`bridge verify` 会输出 `layer : coexists with antigravity-uipatch` 与 `pairs : yes (entry-level, layered with downstream patch)`，表示 `dist/lsDefaults.js` 与备份校验均正常。
- **与 `antigravity-context-unlock` 的关系**
  - `antigravity-context-unlock` 仅修补 `/opt/Antigravity/resources/bin/language_server` 可执行文件，不触碰 `app.asar`。
  - 二者互不干扰，安装与卸载顺序完全独立。

---

## 3. 启动 `antigravity-bridge` 代理服务

### 3.1 方式一：终端前台运行（适合首次调试）

```bash
node ~/antigravity-bridge/bin/antigravity-bridge.mjs serve
```

如需临时指定其他配置文件、数据目录或端口，可附加选项：

```bash
node ~/antigravity-bridge/bin/antigravity-bridge.mjs serve \
  --config "$HOME/.config/antigravity-bridge/config.json" \
  --data-dir "$HOME/.local/share/antigravity-bridge" \
  --listen 127.0.0.1:18425
```

如果官方流量或公网模型需要走本机代理，可在同一命令前传入 `HTTPS_PROXY`（或在 `config.json` 顶层填写 `upstreamProxy`）：

```bash
HTTPS_PROXY="http://127.0.0.1:7890" node ~/antigravity-bridge/bin/antigravity-bridge.mjs serve
```

### 3.2 方式二：配置 `systemd --user` 后台常驻（标准 Linux 桌面环境）

1. 复制服务模板至用户 systemd 目录：
   ```bash
   install -Dm644 ~/antigravity-bridge/systemd/antigravity-bridge.service \
     ~/.config/systemd/user/antigravity-bridge.service
   ```
2. 按需编辑 `~/.config/systemd/user/antigravity-bridge.service`：
   - 核对 `ExecStart=` 中的路径是否为本机 `antigravity-bridge.mjs` 实际路径。
   - 若通过环境变量提供上游代理，取消 `Environment="HTTPS_PROXY=..."` 的注释并填入代理地址。
   - 若在 `config.json` 中使用 `"env:OPENAI_API_KEY"` 等密钥引用，可新建权限为 `0600` 的 `~/.config/antigravity-bridge/env` 文件并在服务文件中启用 `EnvironmentFile=-%h/.config/antigravity-bridge/env`。
3. 重新加载并启用常驻服务：
   ```bash
   systemctl --user daemon-reload
   systemctl --user enable --now antigravity-bridge.service
   systemctl --user status antigravity-bridge.service
   ```
4. 查看运行日志：
   ```bash
   journalctl --user -u antigravity-bridge.service -f
   ```

### 3.3 方式三：无 `systemd` 环境（Docker / Distrobox / WSL / 精简窗口管理器）的后台常驻方案

在没有 `systemd --user` 会话总线或未启用 PID 1 `systemd` 的容器与精简桌面环境中，可以按需求选择以下任意一种纯 POSIX 常驻方式：

- **使用 `nohup` + `setsid` 脱离终端后台运行**
  ```bash
  mkdir -p ~/.local/share/antigravity-bridge
  chmod 700 ~/.local/share/antigravity-bridge
  setsid nohup node ~/antigravity-bridge/bin/antigravity-bridge.mjs serve \
    > ~/.local/share/antigravity-bridge/bridge.log 2>&1 < /dev/null &
  echo $! > ~/.local/share/antigravity-bridge/bridge.pid
  ```
  - 检查健康状态（使用 Node.js 访问本地健康端点，不依赖外部工具）：
    ```bash
    node -e "fetch('http://127.0.0.1:18425/_antigravity-bridge/health').then(r=>r.text()).then(console.log)"
    ```
  - 停止后台进程：
    ```bash
    kill "$(cat ~/.local/share/antigravity-bridge/bridge.pid)"
    ```
- **使用 `tmux` 或 `screen` 会话托管（便于随时附着查看日志）**
  ```bash
  tmux new-session -d -s antigravity-bridge \
    "node ~/antigravity-bridge/bin/antigravity-bridge.mjs serve"
  ```
  - 查看实时输出：`tmux attach -t antigravity-bridge`（按 `Ctrl+B` 再按 `D` 脱离）。
  - 停止会话：`tmux kill-session -t antigravity-bridge`。
- **接入容器或桌面会话的自启动脚本**
  - 在 `~/.xprofile`、窗口管理器自启动配置或容器入口脚本中添加检查并拉起逻辑，避免重复启动：
    ```bash
    if ! node -e "fetch('http://127.0.0.1:18425/_antigravity-bridge/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"; then
      setsid nohup node "$HOME/antigravity-bridge/bin/antigravity-bridge.mjs" serve \
        > "$HOME/.local/share/antigravity-bridge/bridge.log" 2>&1 < /dev/null &
    fi
    ```

---

## 4. 启动 Antigravity 桌面端

`antigravity-bridge patch` 不会自动修改你的 `.desktop` 启动器文件，你可以按习惯选择终端启动或编辑桌面入口文件。

> 安全提示：`AGY_CLOUD_CODE_ENDPOINT` 仅应指向本机环回地址（如 `http://127.0.0.1:18425`），切勿指向不可信的远程主机，以免 Google OAuth 令牌经明文或非受信节点泄露。

- **终端启动（单独使用 `antigravity-bridge`）**
  ```bash
  AGY_CLOUD_CODE_ENDPOINT="http://127.0.0.1:18425" antigravity
  ```
- **终端启动（同时启用 `antigravity-bridge` 与 `antigravity-uipatch`）**
  ```bash
  AGY_CLOUD_CODE_ENDPOINT="http://127.0.0.1:18425" \
  AGY_UI_BUNDLE="$HOME/.local/share/antigravity-externalui" \
  antigravity
  ```
- **桌面应用菜单启动（`.desktop` 文件）**
  - 编辑 `~/.local/share/applications/antigravity.desktop`（若不存在，可从 `/usr/share/applications/antigravity.desktop` 复制并赋予当前用户读写权限）。
  - 注意 `.desktop` 文件不会展开 `$HOME` 或 `~`，请填写实际绝对路径（以下示例以用户 `alice` 为例）：
    ```ini
    # 仅启用 antigravity-bridge
    Exec=env AGY_CLOUD_CODE_ENDPOINT=http://127.0.0.1:18425 /usr/bin/antigravity %U

    # 同时启用 antigravity-bridge 与 antigravity-uipatch
    Exec=env AGY_CLOUD_CODE_ENDPOINT=http://127.0.0.1:18425 AGY_UI_BUNDLE=/home/alice/.local/share/antigravity-externalui /usr/bin/antigravity %U
    ```
- **可选：使用包装脚本启动**
  - 如希望通过单一命令同时确保代理运行并传入环境变量，可在 `~/.local/bin/` 下自行编写简短的 shell 包装脚本，作为可选方式按需使用。

---

## 5. Arch Linux 升级自动同步（Pacman Hook）

每次通过 `pacman -Syu` 升级 `antigravity` 时，系统会覆写 `/opt/Antigravity/resources/app.asar`。

- **手动同步方式**：升级完成后执行一次 `sync`：
  ```bash
  sudo node ~/antigravity-bridge/bin/antigravity-bridge.mjs sync --user "$USER"
  # 若同时使用 antigravity-uipatch，再执行：
  sudo node ~/antigravity-uipatch/antigravity_uipatch.mjs sync --user "$USER"
  ```
- **可选：安装自动同步 Hook（`98-antigravity-bridge.hook`）**
  - 由于 Pacman Hook 以 `root` 身份运行，切勿让 Hook 直接执行普通用户家目录 `/home/<user>/...` 下的脚本（存在本地提权风险）。
  - 须先将运行所需文件（`package.json`、`bin/`、`src/`）复制到 `root:root` 拥有且组/他不可写的系统只读路径，再通过 `pacman-hook --write` 自动完成安全审计并写入 `/etc/pacman.d/hooks/`：
    ```bash
    # 1. 将运行文件安装至系统只读目录（归属 root:root，不可被普通用户写入）
    sudo install -d -o root -g root -m 0755 /usr/local/lib/antigravity-bridge
    sudo cp -a ~/antigravity-bridge/package.json ~/antigravity-bridge/bin ~/antigravity-bridge/src \
      /usr/local/lib/antigravity-bridge/
    sudo chown -R root:root /usr/local/lib/antigravity-bridge
    sudo chmod -R go-w /usr/local/lib/antigravity-bridge

    # 2. 先做 --dry-run 安全审计预演
    sudo node /usr/local/lib/antigravity-bridge/bin/antigravity-bridge.mjs pacman-hook \
      --user "$USER" \
      --script-path /usr/local/lib/antigravity-bridge/bin/antigravity-bridge.mjs \
      --write /etc/pacman.d/hooks/98-antigravity-bridge.hook \
      --dry-run

    # 3. 正式写入 Hook 文件
    sudo node /usr/local/lib/antigravity-bridge/bin/antigravity-bridge.mjs pacman-hook \
      --user "$USER" \
      --script-path /usr/local/lib/antigravity-bridge/bin/antigravity-bridge.mjs \
      --write /etc/pacman.d/hooks/98-antigravity-bridge.hook
    ```
  - 按字典序，`98-antigravity-bridge.hook` 会先于 `99-antigravity-uipatch.hook` 执行，从而在每次升级时自动重建干净的分层补丁栈。

---

## 6. 完整卸载与还原步骤

- **若本机叠加了 `antigravity-uipatch`，请严格按逆序还原**（先外层后内层）：
  ```bash
  # 1. 先还原 antigravity-uipatch（恢复至仅含 bridge 补丁的 app.asar）
  sudo node ~/antigravity-uipatch/antigravity_uipatch.mjs restore --user "$USER"

  # 2. 再还原 antigravity-bridge（逐字节复原为原厂 app.asar）
  sudo node ~/antigravity-bridge/bin/antigravity-bridge.mjs restore --user "$USER"
  ```
- **若仅单独安装了 `antigravity-bridge`**：
  ```bash
  sudo node ~/antigravity-bridge/bin/antigravity-bridge.mjs restore --user "$USER"
  ```
- **清理可选常驻服务、Hook 与本地文件**：
  ```bash
  # 若配置了 systemd 用户服务
  systemctl --user disable --now antigravity-bridge.service
  rm -f ~/.config/systemd/user/antigravity-bridge.service
  systemctl --user daemon-reload

  # 若安装了 Pacman Hook 与系统副本
  sudo rm -f /etc/pacman.d/hooks/98-antigravity-bridge.hook
  sudo rm -rf /usr/local/lib/antigravity-bridge

  # 若不再需要个人配置与状态目录
  rm -rf ~/.config/antigravity-bridge ~/.local/share/antigravity-bridge
  ```
  - 如曾手动修改 `~/.local/share/applications/antigravity.desktop`，删去 `AGY_CLOUD_CODE_ENDPOINT=...` 即可恢复原厂启动项。
