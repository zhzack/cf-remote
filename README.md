# CF-Remote · 跨平台云边协同远程控制平台

基于 **Cloudflare Workers + Durable Objects + D1** 控制面、**无状态可热切换国内 ECS 中继/TURN 节点**、**GitHub Actions 全自动构建发布** 与 **Go 跨平台零依赖单文件 Agent** 构建的个人多设备远程控制、专属域名 SSH 与内网服务映射平台。

> 详细架构、网络拓扑、安全模型与性能管线设计请参阅：[docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) · 后续规划请参阅：[TODO.md](./TODO.md)

---

## 核心特性与需求矩阵

| 能力域 | 核心特性 |
| :--- | :--- |
| **高帧率远程桌面** | 支持 **Windows / macOS / Linux (X11)**；Windows 自动探测 **DXGI 桌面复制 (`ddagrab`) + GPU 硬件编码（NVENC / AMD AMF / Intel QSV）**，内网最高 **120 FPS / 100% 画质 / 25 Mbps**；无硬件加速自动降级 `libx264` 或纯 Go 自适应 JPEG 引擎；首次在桌面机运行自动通过边缘代理下载私有静态 `ffmpeg`，**零手工安装依赖**。 |
| **系统原生远程协议** | **macOS / Linux VNC**：网页端内嵌 `noVNC` 直连原生 Apple Screen Sharing / VNC（`5900`），仅对开放 5900 端口的设备展示入口。<br>**Windows 原生 RDP**：支持自定义 `cfremote://rdp?...` 协议，在设备卡片点击「原生RDP」即可一键拉起 Windows 自带 `mstsc.exe`（同局域网千兆直连，异地自动静默建加密隧道），同时提供 `.rdp` 配置下载。 |
| **高优键鼠 & 移动端触控** | WebRTC `control` 通道设为高优先级 + Agent 端**抢占式输入队列**（点击/按键/滚轮优先于鼠标移动，移动事件最新值合并零积压）；Windows 开启 `Per-Monitor DPI Awareness v2` 精确对齐 4K 缩放坐标；手机端内置 **触控板模式（可见虚拟指针 / 双指右键与滚轮）** + **直点模式** + 底部虚拟工具栏与中文输入条。 |
| **多屏 & 沉浸式控制栏** | 支持多显示器切换及**独立新标签页并行查看多屏**（`/session/desktop|vnc|ssh|terminal/:id` 独立路由，零闪屏）；画面支持 **完整自适应 / 铺满窗口 / 1:1 原画** 3 种显示模式；顶部控制栏默认自动隐藏，按 **`Ctrl + Alt + H`** 呼出、**`Ctrl + Alt + Q`** 随时脱离/恢复键鼠控制；内置 **内网 / 外网双配置自动记忆** 与右上角 **实时帧率/码率/流量监控浮窗**。 |
| **专属域名 SSH & 网页终端** | 每台设备自动分配专属子域名 `r-<slug>.<domain>`，支持网页免密终端、网页密码/私钥 SSH 终端，以及本机 `ssh user@r-<slug>.<domain>`（同局域网 200ms 指纹校验自动走内网千兆 TCP 直连，异地自动走 WSS 隧道）。 |
| **内网子服务子域名映射** | 动态为在线设备的任意本地端口（如 NAS Web、Home Assistant）分配 `https://s-<svc>.<domain>`，支持 SSO / 密码 / 公开鉴权，同局域网自动检测并跳转内网直连。 |
| **加密凭据库 & 统一 SSO** | 接入统一认证中心（JWT SSO），各设备的 VNC / SSH 账号密码经服务端 **AES-256-GCM 加密** 存入个人 Cloudflare D1 数据库，多端浏览器免重复输入自动登录。 |
| **零本地文件部署 & 全自动 OTA** | 支持一行命令在线拉取安装并注册为系统自启服务（Windows 零黑框 VBS 启动器 + PATH + `cfremote://` 协议 / macOS LaunchAgent + 永久本地签名证书不掉权限 / Linux `systemd`）；支持网页填写 SSH 账号密码远程部署（含局域网 Agent 跳板）；**GitHub Release 发版后自动同步 ECS 并全员推送 OTA 热更新**，也支持网页一键推送升级。 |
| **无状态中继 & 应急灾备** | 所有重要配置、设备、凭据与审计日志均保存在 Cloudflare D1，ECS 节点完全无状态；更换 ECS 只需网页新增节点并点「设为主节点」，全部在线设备 10 秒内无感切服；即使所有 ECS 离线，Cloudflare **`EdgeRelay` Durable Object** 自动接管应急信令。 |

---

## 系统总体架构

```mermaid
flowchart TB
    subgraph Client["控制端（PC 浏览器 / 手机浏览器 / 本机 SSH & mstsc）"]
        Browser["Web 控制台 & /session/* 会话页"]
        NativeCLI["本机 CLI: ssh-proxy / tcp-proxy / cfremote://"]
    end

    subgraph CF["Cloudflare 边缘控制面（核心状态永久持久化）"]
        EdgeNet["EdgeNet 泛域名网关 (*.domain)\nService Binding 转发 r-* / s-*"]
        Worker["cf-remote Worker (Hono + Vite React)"]
        D1[("Cloudflare D1\n设备 / 加密凭据 / 中继 / 子服务 / 审计")]
        EdgeDO["EdgeRelay Durable Object\n(全 ECS 离线时自动应急接管)"]
        SSO["cf-auth 统一认证中心 (JWT SSO)"]
        Worker --- D1
        Worker --- EdgeDO
        Worker --- SSO
        EdgeNet -- "r-* / s-*" --> Worker
    end

    subgraph Relay["无状态国内 ECS 中继节点（可随时热切换）"]
        Tunnel["cloudflared 出站隧道\n(绕过未备案域名 80/443 拦截)"]
        RelayBin["remote-relay 单二进制 (~2MB RAM)\nWSS 信令 + 二进制缓存 + OTA 广播"]
        TURN["内置 STUN / TURN (UDP/TCP 3478)\n直连公网 IPv4 零域名 SNI"]
        Tunnel --> RelayBin
    end

    subgraph Agents["被控端设备（Go 零依赖跨平台 Agent）"]
        Win["Windows 11\nDXGI ddagrab + GPU H.264 + RDP 3389"]
        Mac["macOS Apple Silicon\nscreencapture + 本地持久化证书 + 原生 VNC 5900"]
        Linux["Linux / NAS / 云主机\nX11/无头 + systemd + 内网跳板"]
    end

    Browser --> Worker
    Browser -- "WebRTC LAN 直连 (1-2ms) / P2P" <--> Agents
    Browser -- "WSS 信令 / VNC & RDP 隧道" <--> Tunnel
    NativeCLI -- "同局域网 TCP 直连 / 异地 WSS" <--> Agents
    Agents -- "出站 WSS (自动断网重连 + OTA)" <--> Tunnel
    Browser -. "无法 P2P 时媒体中继" .-> TURN
    Agents -. "无法 P2P 时媒体中继" .-> TURN
```

---

## 仓库目录结构

```text
cf-remote/
├── web/                          # Cloudflare Worker + Vite React 前端
│   ├── server/                   # Hono API 后端
│   │   ├── index.ts              # 入口、D1 自动迁移、s-* 子服务路由、Edge DO 兜底
│   │   ├── auth.ts               # cf-auth SSO JWT 鉴权
│   │   ├── crypto.ts             # HMAC 票据签发、TURN 临时凭据、AES-256-GCM 凭据加密
│   │   ├── relayResolver.ts      # 活跃 ECS 中继解析与应急 DO 切换
│   │   ├── durable/EdgeRelay.ts  # Cloudflare Durable Object 应急信令中继
│   │   └── routes/               # devices / relays / services / install / auth
│   └── src/                      # React + Tailwind 前端
│       ├── App.tsx               # 主控台 & /session/* 独立会话路由
│       └── components/           # DeviceList / RemoteDesktop / RemoteVNC / RemoteTerminal / NativeRDPModal / PairDeviceModal / RelayNodesPanel / ServicesPanel
├── relay/                        # 国内 ECS 无状态中继服务端（Go 单二进制）
│   ├── main.go                   # HTTP/WSS 网关、/internal/push-update、/dl 缓存下载
│   ├── hub.go                    # 在线设备注册表、会话转发、HTTP/TCP 隧道、OTA 广播
│   ├── turn.go                   # 内置 Pion STUN/TURN 媒体中继
│   ├── downloads.go              # GitHub Releases 二进制自动同步缓存
│   └── ssh_deploy.go             # 公网 SSH 一键远程部署执行器
├── agent/                        # 跨平台被控端客户端（Go 零 CGO 五平台编译）
│   ├── main.go                   # 主循环、20s Ping/75s 超时断网重连、CLI 子命令
│   ├── rtc.go                    # WebRTC PeerConnection、高优抢占式输入调度器
│   ├── screen.go                 # DXGI ddagrab + GPU H.264 (NVENC/AMF/QSV) + JPEG 引擎
│   ├── screen_capture_*.go       # Windows / Linux / macOS 平台抓屏实现
│   ├── input_*.go                # Windows DPI-Aware / macOS cliclick / Linux 输入注入
│   ├── ffmpeg_bundled.go         # 桌面机自动静默下载私有静态 ffmpeg
│   ├── lan_fingerprint.go        # :18799/_rc_lan_ping 与本机环回 /_rc_lan_probe 探针
│   ├── ssh_pty.go / ssh_tcp.go   # Web 密码 SSH 终端、ssh-proxy、tcp-proxy
│   ├── rdp_launcher.go           # cfremote://rdp?... 一键拉起原生 mstsc.exe
│   ├── updater.go                # 自动检查 + 服务端推送 OTA 热更新（含 macOS 证书重签）
│   ├── service.go                # 跨平台开机自启服务管理
│   └── proxy_http.go             # s-* 子域名本地服务 HTTP 反向代理
├── .github/workflows/release.yml # 打 Tag 自动构建 7 份二进制并触发 CI 同步与 OTA 推送
├── docs/ARCHITECTURE.md          # 需求、架构、网络、安全与性能深度技术文档
└── TODO.md                       # 后续待办（如网页内原生 RDP）
```

---

## 快速使用

### 1. 一行命令添加设备（零本地文件）
在网页控制台点击「添加设备」生成 15 分钟配对码后，在目标机器执行：

- **Linux / macOS**：
  ```bash
  curl -fsSL "https://<your-remote-domain>/install.sh?code=<PAIR_CODE>&service=1" | bash
  ```
- **Windows (PowerShell)**：
  ```powershell
  irm "https://<your-remote-domain>/install.ps1?code=<PAIR_CODE>&service=1" | iex
  ```
- **网页 SSH 远程一键安装**：直接在控制台「SSH 远程部署」填写目标 IP、账号、密码/私钥（支持选局域网已在线设备作为跳板部署内网机器）。

### 2. 本机命令行直连专属域名 SSH
在控制端电脑的 `~/.ssh/config` 加入一次配置：
```sshconfig
Host r-*.<your-domain>
  ProxyCommand remote-agent ssh-proxy %h %p
```
之后任意终端直接连接（同局域网自动走千兆内网直连，异地自动走加密隧道）：
```bash
ssh <user>@r-win11.<your-domain>
```

### 3. 远程控制常用快捷键
| 快捷键 | 功能 |
| :--- | :--- |
| **`Ctrl + Alt + H`** | 呼出 / 隐藏顶部悬浮控制栏（默认自动隐藏，100% 全屏画面） |
| **`Ctrl + Alt + Q`** | 脱离 / 重新接管远端键鼠控制（切回仅观看模式） |

### 4. 发布新版本与自动 OTA 升级
推送版本 Tag 即可自动触发 GitHub Actions 编译全平台二进制、缓存到 ECS 并向所有在线设备推送 OTA 升级：
```bash
git tag v0.3.2
git push origin v0.3.2
```

---

## 安全说明

- 本仓库为公开仓库，**严禁在代码或配置中写入任何明文密钥、密码或私钥**。
- Cloudflare Worker 密钥（`JWT_SECRET`、`RELAY_SECRET`、`TURN_SECRET`）统一通过 `wrangler secret put` 注入；GitHub Actions 仅通过 Repository Secrets 保存同步凭据。
- 用户可选保存的设备 VNC / SSH 凭据均在 Cloudflare Worker 侧使用 **AES-256-GCM** 加密后存储于用户自己的 D1 数据库，仅对设备归属账号解密下发。
