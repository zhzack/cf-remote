# CF-Remote · 跨平台云边协同远程控制与内网穿透平台 (v0.5.0)

基于 **Cloudflare Workers + Durable Objects + D1** 控制面、**一体化无状态国内 ECS 中继/TURN/FRP 节点 (`remote-relay`)**、**GitHub Actions 全自动校验与发版** 与 **Go 跨平台零依赖单文件 Agent (`remote-agent`)** 构建的个人多设备远程控制、四级智能路由穿透、专属域名 SSH 与内网服务映射平台。

> 详细架构、网络拓扑、安全模型与性能管线设计请参阅：[docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) · 后续规划与进度请参阅：[TODO.md](./TODO.md)

---

## 核心特性与能力矩阵 (v0.5.0)

| 能力域 | 核心特性 |
| :--- | :--- |
| **四级极速智能路由** | Agent、Web VNC、`ssh-proxy` / `tcp-proxy` / 原生 RDP 均按 **① 局域网直连 (~1ms) → ② WebRTC P2P XTCP 打洞 (~10–15ms，零 ECS 流量) → ③ 国内 ECS 直连 (`:8001/_cf_remote`, ~20ms) / 国内 TURN (~30ms) → ④ Cloudflare WSS / Edge DO 兜底** 四级自动择优，彻底告别海外 `cloudflared` 高延迟绕路。 |
| **高帧率 WebRTC 桌面** | 支持 **Windows / macOS / Linux (X11)**；Windows 自动探测 **DXGI 桌面复制 (`ddagrab`) + GPU 硬件编码（NVENC / AMD AMF / Intel QSV）**，内网最高 **120 FPS / 100% 画质 / 25 Mbps**；无硬件加速自动降级 `libx264` 或纯 Go 自适应 JPEG 引擎；首次在桌面机运行自动静默下载私有静态 `ffmpeg`，**零手工安装依赖**。 |
| **系统原生 VNC / RDP** | **网页原生 VNC (noVNC over WebRTC DataChannel)**：优先建立有序二进制 WebRTC DataChannel (`tcp:127.0.0.1:<port>`) 直连原生 Apple Screen Sharing / VNC（`5900`），实现 **1ms 局域网 / 15ms P2P / 30ms 国内 TURN**，超时 3.5 秒自动无感降级云端 WSS，顶栏实时展示当前路由标签。<br>**Windows 原生 RDP**：支持自定义 `cfremote://rdp?...` 协议，在设备卡片点击「原生RDP」即可一键拉起 Windows 自带 `mstsc.exe`（同局域网千兆直连，异地自动四级择优建隧道），同时支持下载 `.rdp` 配置。 |
| **一体化 `remote-relay` & 内置 FRP** | 单一 Go 二进制集成 **WSS 信令 + Pion STUN/TURN (`:3478`) + 内置 FRP 公网 TCP 端口映射（带本地磁盘持久化，ECS 重启秒恢复）+ 内嵌标准 `frps v0.61.1 (:7000)`**（支持路由器 / OpenWrt / 独立 `frpc` 接入 XTCP P2P 与 TCP 中转），总常驻内存仅 **~18–24 MB**。 |
| **高优键鼠 & 移动端触控** | WebRTC `control` 通道设为高优先级 + Agent 端**抢占式输入队列**（点击/按键/滚轮优先于鼠标移动，移动事件最新值合并零积压）；Windows 开启 `Per-Monitor DPI Awareness v2` 精确对齐 4K 缩放坐标；手机端内置 **触控板模式（可见虚拟指针 / 双指右键与滚轮）** + **直点模式** + 底部虚拟工具栏与中英文输入（macOS 自动使用 `Cmd+V`，Win/Linux 使用 `Ctrl+V`）。 |
| **多屏 & 沉浸式控制栏** | 支持多显示器切换及**独立新标签页并行查看多屏**（`/session/desktop\|vnc\|ssh\|terminal/:id` 独立路由，零闪屏）；顶部控制栏默认自动隐藏，按 **`Ctrl + Alt + H`** 呼出、**`Ctrl + Alt + Q`** 随时脱离/恢复键鼠控制；内置 **内网 / 外网双配置自动记忆** 与右上角 **实时帧率/码率/流量监控浮窗**。 |
| **专属域名 SSH & 子服务映射** | 每台设备自动分配 `r-<slug>.<domain>`，支持网页免密终端、网页密码/私钥 SSH 终端及本机 `ssh user@r-<slug>.<domain>`；动态为在线设备本地端口分配 `https://s-<svc>.<domain>`，支持 SSO / 密码 / 公开鉴权与同局域网指纹探测直连。 |
| **HTTPS SHA-256 空闲感知 OTA** | GitHub Actions 自动执行 `go vet` + `tsc --noEmit` 验证、注入版本构建 7 份二进制并同步至 ECS 缓存；Agent 通过 HTTPS 极速下载（实测 **~40 Mbps**）并强制执行 **SHA-256 校验** + `version` 自检；支持 **空闲感知热升级**（存在活跃远控/终端/隧道会话时自动延后重启，待空闲后再无缝切换）；macOS 持久化本地签名证书跨版本不掉权限。 |
| **无状态中继 & 应急灾备** | 所有核心状态（设备、加密凭据、FRP 端口映射、子服务、中继池与审计日志）均永久存储在 Cloudflare D1；更换 ECS 只需网页新增节点并点「设为主节点」，全员 10 秒内无感切服并自动同步 FRP 规则；即使所有 ECS 离线，Cloudflare **`EdgeRelay` Durable Object** 自动接管应急信令。 |

---

## 系统总体架构

```mermaid
flowchart TB
    subgraph Client["控制端（PC 浏览器 / 手机浏览器 / 本机 SSH & mstsc / frpc）"]
        Browser["Web 控制台 & /session/* 会话页\n(React Lazy 分包 + noVNC WebRTC)"]
        NativeCLI["本机 CLI: ssh-proxy / tcp-proxy / cfremote:// / frpc"]
    end

    subgraph CF["Cloudflare 边缘控制面（核心状态永久持久化）"]
        EdgeNet["EdgeNet 泛域名网关 (*.domain)\nService Binding 转发 r-* / s-*"]
        Worker["cf-remote Worker (Hono + Vite React)"]
        D1[("Cloudflare D1\n设备 / 凭据 / 端口映射 / 子服务 / 中继 / 审计")]
        EdgeDO["EdgeRelay Durable Object\n(全 ECS 离线时自动应急接管)"]
        SSO["cf-auth 统一认证中心 (JWT SSO)"]
        Worker --- D1
        Worker --- EdgeDO
        Worker --- SSO
        EdgeNet -- "r-* / s-*" --> Worker
    end

    subgraph Relay["无状态国内 ECS 一体化节点 (~18-24 MB RAM，可热切换)"]
        Direct["国内 20ms 直连入口\n:8001/_cf_remote (HTTP/WS)"]
        Tunnel["cloudflared 出站隧道\n(控制面回源 & CF 兜底)"]
        RelayBin["remote-relay 单二进制\nWSS 信令 + 二进制缓存 + 内置 FRP 持久化"]
        TURN["内置 Pion STUN/TURN (:3478 UDP/TCP)"]
        FRPS["内嵌标准 frps v0.61.1 (:7000)\n支持 TCP / XTCP P2P"]
        Direct --> RelayBin
        Tunnel --> RelayBin
        RelayBin --- TURN
        RelayBin --- FRPS
    end

    subgraph Agents["被控端设备（Go 零依赖跨平台 Agent）"]
        Win["Windows 11\nDXGI ddagrab + GPU H.264 + RDP 3389"]
        Mac["macOS Apple Silicon\nscreencapture + 本地持久化证书 + 原生 VNC 5900"]
        Linux["Linux / NAS / 云主机\nX11/无头 + systemd + 内网跳板"]
    end

    Browser --> Worker
    Browser -- "① LAN 1ms / ② WebRTC P2P 10-15ms\n(桌面 / 终端 / Web VNC DataChannel)" <--> Agents
    Browser -- "③ 国内 ECS 20ms / TURN 30ms" <--> Direct
    NativeCLI -- "① LAN / ② P2P XTCP / ③ ECS 20ms / frps :7000" <--> Agents
    Agents -- "出站直连 ECS 20ms (自动回退 CF / Edge DO)" <--> Direct
    Browser -. "无法 P2P 时媒体/VNC 中继" .-> TURN
    Agents -. "无法 P2P 时媒体/VNC 中继" .-> TURN
```

---

## 仓库目录结构

```text
cf-remote/
├── web/                              # Cloudflare Worker + Vite React 前端
│   ├── server/                       # Hono API 后端
│   │   ├── index.ts                  # 入口、D1 自动迁移、s-* 子服务路由、Edge DO 兜底
│   │   ├── auth.ts                   # cf-auth SSO JWT 鉴权
│   │   ├── crypto.ts                 # HMAC 票据签发、TURN 临时凭据、AES-256-GCM 凭据加密
│   │   ├── relayResolver.ts          # 活跃 ECS 中继解析（含 :8001/_cf_remote 直连）与 DO 切换
│   │   ├── durable/EdgeRelay.ts      # Cloudflare Durable Object 应急信令中继
│   │   └── routes/                   # devices / forwards / relays / services / install / auth
│   └── src/                          # React + Tailwind 前端（Vite manualChunks 按需分包）
│       ├── App.tsx                   # 主控台 & /session/* 独立会话路由 (React.lazy)
│       ├── lib/
│       │   ├── rtcClient.ts          # WebRTC 桌面/终端会话客户端与统计路由判定
│       │   └── vncRtcAdapter.ts      # Web VNC over WebRTC DataChannel (noVNC Websock 适配器)
│       └── components/               # DeviceList / RemoteDesktop / RemoteVNC / RemoteTerminal /
│                                     # ForwardsPanel / NativeRDPModal / PairDeviceModal /
│                                     # RelayNodesPanel / ServicesPanel
├── relay/                            # 国内 ECS 一体化中继服务端（Go 单二进制，~18-24 MB RAM）
│   ├── main.go                       # HTTP/WSS 网关、:8001/_cf_remote、/internal/push-update、/dl 缓存
│   ├── hub.go                        # 在线设备注册表、会话信令、HTTP/TCP 隧道、OTA 广播
│   ├── turn.go                       # 内置 Pion STUN/TURN 媒体中继 (:3478)
│   ├── port_forward.go               # 内置 FRP 公网 TCP 端口穿透引擎（含本地磁盘持久化）
│   ├── frps_embed.go                 # 内嵌标准 frps v0.61.1 服务端 (:7000，支持 TCP/XTCP)
│   ├── downloads.go                  # GitHub Releases 二进制与 checksums.txt 自动同步缓存
│   ├── auth.go                       # HMAC 票据与控制面鉴权
│   └── ssh_deploy.go                 # 公网 SSH 一键远程部署执行器
├── agent/                            # 跨平台被控端客户端（Go 零 CGO 五平台编译）
│   ├── main.go                       # 主循环、20ms 国内 ECS 直连优先 + 自动断网重连、CLI 子命令
│   ├── rtc.go                        # WebRTC PeerConnection、高优抢占式输入调度器
│   ├── p2p_tcp.go                    # WebRTC P2P XTCP (`tcp:<host>:<port>` DataChannel 桥接)
│   ├── screen.go / screen_capture_*  # DXGI ddagrab + GPU H.264 (NVENC/AMF/QSV) + JPEG 引擎
│   ├── input_*.go                    # Windows DPI-Aware / macOS cliclick / Linux 输入注入
│   ├── ffmpeg_bundled.go             # 桌面机自动静默下载私有静态 ffmpeg
│   ├── lan_fingerprint.go            # :18799/_rc_lan_ping 与本机环回 /_rc_lan_probe 探针
│   ├── ssh_pty.go / ssh_tcp.go       # Web 密码 SSH 终端、四级择优 ssh-proxy / tcp-proxy
│   ├── rdp_launcher.go               # cfremote://rdp?... 一键拉起原生 mstsc.exe
│   ├── updater.go                    # HTTPS SHA-256 校验 + 空闲感知 40 Mbps OTA 热更新
│   ├── service.go                    # 跨平台开机自启服务管理 (systemd / LaunchAgent / VBS)
│   └── proxy_http.go                 # s-* 子域名本地服务 HTTP 反向代理
├── .github/workflows/release.yml     # 预检 (go vet + tsc) → 注入版本构建 7 份二进制 → 发布并同步 ECS
├── docs/ARCHITECTURE.md              # 需求、架构、四级路由、安全与性能深度技术文档
└── TODO.md                           # 后续待办与已完成里程碑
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

### 2. 本机命令行直连专属域名 SSH / 端口代理
在控制端电脑的 `~/.ssh/config` 加入一次配置：
```sshconfig
Host r-*.<your-domain>
  ProxyCommand remote-agent ssh-proxy %h %p
```
之后任意终端直接连接（自动按 `LAN 1ms → P2P XTCP 10ms → 国内 ECS 20ms → CF 兜底` 四级择优）：
```bash
ssh <user>@r-win11.<your-domain>
```

### 3. 公网端口穿透 (FRP) 与内嵌标准 `frps`
- **零配置内置 FRP**：在控制台「端口穿透 (FRP)」页添加规则，直接将内网任意端口（RDP 3389 / VNC 5900 / SSH 22 / NAS Web）暴露至 ECS 公网端口，规则同时持久化到 D1 与 ECS 本地磁盘，换 ECS 一键全量迁移。
- **标准 `frpc` / XTCP 接入**：在「端口穿透 (FRP)」页下方一键生成 `frpc.toml`（支持 XTCP P2P 与标准 TCP），直连内嵌在 `remote-relay` 中的 `frps v0.61.1 (:7000)`。

### 4. 远程控制常用快捷键
| 快捷键 | 功能 |
| :--- | :--- |
| **`Ctrl + Alt + H`** | 呼出 / 隐藏顶部悬浮控制栏（默认自动隐藏，100% 全屏画面） |
| **`Ctrl + Alt + Q`** | 脱离 / 重新接管远端键鼠控制（切回仅观看模式） |

### 5. 发布新版本与自动 OTA 升级
推送版本 Tag 即可自动触发 GitHub Actions 预检、注入版本号构建全平台二进制、缓存到 ECS 并向所有在线设备推送空闲感知 OTA 升级：
```bash
git tag v0.5.0
git push origin v0.5.0
```

---

## 安全说明

- 本仓库为公开仓库，**严禁在代码或配置中写入任何明文密钥、密码、私钥或个人内网拓扑敏感信息**。
- Cloudflare Worker 密钥（`JWT_SECRET`、`RELAY_SECRET`、`TURN_SECRET`）统一通过 `wrangler secret put` 注入；GitHub Actions 仅通过 Repository Secrets 保存同步凭据。
- 用户可选保存的设备 VNC / SSH 凭据均在 Cloudflare Worker 侧使用 **AES-256-GCM** 加密后存储于用户自己的 D1 数据库，仅对设备归属账号解密下发。
- Agent OTA 更新强制通过 HTTPS 下载并核验 `checksums.txt` 的 **SHA-256** 摘要，避免中间人篡改。
