# CF-Remote 需求、架构与网络设计文档 (v0.5.0)

本文档完整记录 **CF-Remote (v0.5.0)** 的业务需求、三层系统架构、四级智能路由与 NAT 穿透策略、一体化 `remote-relay`（信令 + TURN + 内置 FRP + 内嵌 `frps`）、Web VNC over WebRTC DataChannel、视频与控制性能管线、安全模型及 SHA-256 空闲感知 OTA 运维体系。

---

## 1. 背景与核心需求

### 1.1 痛点与设计目标
1. **跨平台统一远控**：一套平台同时覆盖 Windows 11 桌面主机、macOS (Apple Silicon)、Linux 桌面（Ubuntu）、无头 NAS（飞牛 fnOS）及公网云服务器，支持 PC 浏览器与手机浏览器随时接入。
2. **高画质低延迟 + 原生协议极速直通**：
   - 浏览器内提供 **60～120 FPS WebRTC 远程桌面**，满足日常高频操作；
   - **网页原生 VNC over WebRTC DataChannel**：优先建立 `tcp:127.0.0.1:<port>` 有序二进制数据通道（局域网 **1ms** / P2P **15ms** / 国内 TURN **30ms**），彻底绕过海外 `cloudflared`，超时 3.5 秒无感降级云端 WSS；
   - **Windows 原生 RDP**：通过自定义 `cfremote://` 协议一键拉起 `mstsc.exe`，结合四级路由直连 `3389` 端口，覆盖锁屏/息屏/声音/多屏需求。
3. **四级智能路由（彻底消除海外绕路）**：
   - 自动按 **① 局域网直连 (~1ms) → ② WebRTC P2P XTCP 打洞 (~10–15ms) → ③ 国内 ECS 20ms 直连 (`:8001/_cf_remote`) / 国内 TURN → ④ Cloudflare 边缘兜底** 逐级择优，避免未备案域名的海外 `cloudflared` 425ms 往返。
4. **控制面与数据面解耦 + 一体化轻量中继**：
   - 重要状态（设备、加密凭据、FRP 端口映射、子服务、中继节点、审计日志）全部持久化在 **Cloudflare D1**；
   - 国内低配 ECS 仅需运行 **单一进程 `remote-relay`**（~18–24 MB RAM），同时承载 WSS 信令、Pion STUN/TURN、内置 FRP 公网端口映射（带本地磁盘持久化）与内嵌标准 `frps v0.61.1 (:7000)`；
   - 更换 ECS 只需网页配置新节点并一键切服，所有在线设备 10 秒内无感重连，FRP 规则同步迁移；全部 ECS 宕机时自动降级到 **Cloudflare Durable Object** 应急接管。
5. **零手工运维与安全空闲感知 OTA**：
   - 客户端单文件零依赖、一行命令在线拉取并注册开机自启；
   - 桌面机自动静默集成私有静态 `ffmpeg`，无需用户手工装编码器；
   - GitHub Actions 预检发版后，Agent 通过 HTTPS（~40 Mbps）下载新版、执行 **SHA-256 校验** 与 `version` 自检，并在**空闲感知**下安全完成热切换（有活跃远程会话时推迟重启直至会话结束）。

---

## 2. 系统总体架构

系统分为 **控制面（Cloudflare）**、**一体化中继面（国内 ECS `remote-relay`）** 和 **端侧（Cross-Platform Agent）** 三层：

```mermaid
flowchart LR
    subgraph Control["1. 控制面 (Cloudflare Edge)"]
        UI["Vite + React SPA\nReact.lazy + manualChunks 分包\n/session/* 独立会话路由"]
        API["Hono API Worker\n鉴权 / 票据 / 加密凭据 / 安装脚本 / FRP 同步"]
        D1[("D1 SQLite\ndevices / device_port_forwards\nrelay_nodes / device_services / audit_logs")]
        DO["EdgeRelay Durable Object\n应急信令中继"]
        UI --> API
        API --> D1
        API --> DO
    end

    subgraph Relay["2. 一体化国内 ECS 节点 (remote-relay 单进程, ~18-24 MB RAM)"]
        Direct["国内直连入口\n:8001/_cf_remote (20ms)"]
        CFd["cloudflared HTTP2 隧道\n(控制面回源 / CF 兜底)"]
        Hub["remote-relay Hub\nWSS 信令 / TCP&HTTP 隧道 / OTA 广播"]
        FRP["内置 FRP TCP 端口穿透\n(本地磁盘持久化，重启秒恢复)"]
        FRPS["内嵌标准 frps v0.61.1 (:7000)\nTCP & XTCP P2P 兼容"]
        Turn["内置 Pion STUN/TURN\n(IPv4 UDP/TCP 3478)"]
        Cache["GitHub Release 本地镜像缓存\n(含 checksums.txt)"]
        Direct --> Hub
        CFd --> Hub
        Hub --- FRP
        Hub --- FRPS
        Hub --- Turn
        Hub --- Cache
    end

    subgraph Agent["3. 被控端 (Go 零 CGO 单文件)"]
        Core["WS 守护进程\n国内 20ms 直连优先 + 自动重连"]
        Cap["视频引擎\nDXGI ddagrab + GPU H.264 / JPEG"]
        Inp["抢占式高优输入调度器\nDPI-Aware / cliclick"]
        P2P["WebRTC P2P XTCP 引擎\ntcp:<host>:<port> DataChannel"]
        Net["LAN 指纹探针 (:18799)\nssh-proxy / tcp-proxy / open-url"]
        OTA["空闲感知 OTA 自更新器\nHTTPS 40Mbps + SHA-256 + 证书重签"]
        Core --- Cap
        Core --- Inp
        Core --- P2P
        Core --- Net
        Core --- OTA
    end

    API -- "内部控制 API\n(X-Relay-Secret)" --> CFd
    Core -- "出站直连 20ms (兜底 CF)" --> Direct
    UI -- "WebRTC 媒体 / 终端 / Web VNC DataChannel" <--> Core
    UI -. "国内 TURN 30ms 兜底" .-> Turn
    Core -. "国内 TURN 30ms 兜底" .-> Turn
```

### 2.1 三层职责划分
- **Cloudflare Worker (`cf-remote`)**：
  - 托管经 Vite 代码分割优化的前端 SPA（`novnc` / `xterm` / `lucide` 独立分包 + 面板/会话模块 `React.lazy` 懒加载）与全套 REST API；
  - 校验 `cf-auth` 颁发的 SSO JWT，签发短时效 HMAC-SHA256 中继票据（`agent` / `client` / `ssh_tcp`）与 RFC 5389 TURN 临时凭据；
  - 为 `POST /api/devices/:id/vnc-ticket` 同时签发 WebRTC 信令票据 (`rtc`) 与 WSS 兜底地址 (`ws_url`)；
  - 持久化管理 `device_port_forwards` 规则，创建/启停/删除/切服时自动下发至活跃 ECS 节点；
  - 通过 EdgeNet（`cf-edgeNet`）的 **Service Binding (`CF_REMOTE`)** 共享根域免费泛域名 SSL，直接承接 `r-<slug>.<domain>` 设备入口与 `s-<svc>.<domain>` 子服务反代。
- **一体化无状态国内 ECS (`remote-relay`, ~18–24 MB RAM)**：
  - 单文件 Go 程序，零外部数据库依赖；
  - 暴露国内 20ms 直连端点 `:8001/_cf_remote`（HTTP/WS，无需域名 SNI）及 `cloudflared` 隧道回源端口，维护在线 Agent 连接表、WebRTC SDP/ICE 信令、TCP/HTTP 隧道与 OTA 广播；
  - **内置 FRP 端口转发 (`port_forward.go`)**：在 ECS 上动态监听公网 TCP 端口并透明转发至在线 Agent 内网目标，同时将规则列表持久化至本地 JSON 文件，进程或宿主机重启后立即自动恢复监听；
  - **内嵌标准 `frps v0.61.1` (`frps_embed.go`)**：进程内直接启动标准 `frps` 服务（默认 `:7000`），路由器 / OpenWrt / 独立机器可直接使用标准 `frpc.toml` 接入 TCP 或 XTCP 点对点穿透；
  - **内置 Pion STUN/TURN (`turn.go`)**：监听 UDP/TCP `3478` 与中继端口段 `49152–49352`，解决国内双对称 NAT 穿透问题。
- **跨平台 Agent (`remote-agent`)**：
  - 纯 Go 零 CGO 编译为 5 个平台独立二进制（`windows/amd64`、`darwin/arm64`、`darwin/amd64`、`linux/amd64`、`linux/arm64`），编译期通过 `-ldflags="-s -w -X main.AgentVersion=..."` 注入版本号；
  - 启动后向控制面换取活跃中继票据，优先直连国内 ECS `:8001/_cf_remote`（~20ms），不可达时自动回退 Cloudflare 隧道与 `EdgeRelay` Durable Object；
  - `p2p_tcp.go` 实现了基于 WebRTC DataChannel（标签 `tcp:<host>:<port>`）的 XTCP 零中转点对点 TCP 桥接，同时服务于本机 CLI (`ssh-proxy`/`tcp-proxy`) 与浏览器端 **Web VNC over WebRTC**。

---

## 3. 网络架构与四级智能路由

### 3.1 国内 ECS 未备案域名拦截规避与 20ms 直连方案
国内云厂商（如阿里云 ECS）安全网关会对未备案域名的公网 `80/443` HTTP/TLS SNI 流量执行 TCP RST 拦截。v0.5.0 采用 **非 80/443 国内直连 + Cloudflare 边缘控制回源 + IPv4 TURN** 三轨架构：
- **国内 20ms 直连数据/信令通道 (`ws://<ECS_IP>:8001/_cf_remote`)**：非标准 80/443 端口且不依赖未备案域名 SNI，Agent 与本机 CLI 直连国内 ECS 仅 ~20ms RTT，彻底消除海外 `cloudflared` 绕路；
- **Cloudflare 边缘回源通道 (`wss://relay.<domain>`)**：ECS 上运行轻量 `cloudflared` 出站隧道反代本机 `remote-relay`，供 Cloudflare Worker 内部 API 调用及浏览器 HTTPS 环境下的 WSS 兜底；
- **媒体 STUN/TURN 通道 (`<ECS_IP>:3478`)**：WebRTC ICE 直接使用 ECS 公网 **IPv4 地址 + 端口**，国内实测 ~30ms 稳定中继。

### 3.2 四级智能路由优先级（桌面 / Web VNC / SSH / RDP / TCP 隧道）

```mermaid
sequenceDiagram
    participant C as 控制端 (浏览器 / CLI)
    participant W as Cloudflare Worker
    participant R as 国内 ECS remote-relay (:8001 / :3478)
    participant A as 被控端 Agent

    C->>W: 请求连接票据 (/connect | /vnc-ticket | /resolve-ssh)
    W-->>C: 返回 LAN 指纹 + WebRTC 票据(ICE/TURN) + 国内 ECS 直连地址 + CF WSS 兜底
    Note over C,A: Tier 1 · 局域网直连 (~1ms)<br/>环回探针/WebRTC host-host 命中，零公网流量
    Note over C,A: Tier 2 · WebRTC P2P XTCP 打洞 (~10-15ms)<br/>STUN/IPv6 点对点直连 DataChannel (tcp:127.0.0.1:port)，零 ECS 带宽
    Note over C,A: Tier 3 · 国内 ECS 直连 (~20ms) / 国内 TURN (~30ms)<br/>直连 ECS :8001/_cf_remote 或 TURN :3478 加密中继
    Note over C,A: Tier 4 · Cloudflare WSS / EdgeRelay DO 兜底<br/>任意极端网络环境下保底 100% 连通
```

### 3.3 Web VNC over WebRTC DataChannel 管线 (`vncRtcAdapter.ts`)
- 浏览器打开原生 VNC 时，若 `VNCTicketResponse` 包含 `rtc` 票据，前端首先通过 `connectVNCOverRTC()`（超时 3.5s）建立 `RTCPeerConnection` 并创建有序二进制 `RTCDataChannel`（标签 `tcp:127.0.0.1:<port>`）；
- Agent 端 `attachAgentTCPDataChannel` 在通道打开瞬间拨号本机 `127.0.0.1:<port>` 并双向透传原始 RFB 字节流（带 SCTP 发送背压控制）；
- 前端 `VNCRtcChannelAdapter` 完整实现 `@novnc/novnc` `Websock.attach()` 所需的 WebSocket 接口（含 `protocol`、`readyState`、`binaryType`、`bufferedAmount` 及微任务早期字节队列缓存，防止 VNC 服务端首包 `RFB 003.008\n` 竞态丢失）；
- 握手成功即刻以 **局域网直连 (1ms) / P2P 直连 (15ms) / 国内 TURN (30ms)** 渲染原生桌面；若 3.5 秒内未建立成功，自动无缝降级至 `ticket.ws_url`（云端 WSS），HUD 实时展示当前通道类型。

### 3.4 三层同局域网识别机制（防 CGNAT 误判、穿透代理与双栈 IPv6）
1. **本机环回实测探针（最高精度，穿透代理）**：
   - 每个 Agent 在 `:18799` 暴露 `/_rc_lan_ping` 与仅限环回的 `http://127.0.0.1:18799/_rc_lan_probe?targets=...`；
   - 前端仅在存在可探测目标时请求，且在无本地 Agent 时自动执行 **60 秒失败退避**，避免控制台持续报错。
2. **服务端 IPv6 `/64` 前缀 + 双栈内网段关联（面向无 Agent 的手机端）**：
   - Worker 支持 IPv4 精确匹配及 IPv6 前 64 位网络前缀匹配，并关联同一账号下命中公网段的私有 `/24` 子网。
3. **WebRTC ICE 实时验证**：
   - 会话建立后读取单次 `pc.getStats()` 同时完成码率/FPS/RTT 采集与路由分类（去重零冗余调用），仅在路由变化时触发状态更新。

### 3.5 专属域名与子服务映射路由
通过 EdgeNet（`cf-edgeNet`）的 `CF_REMOTE` Service Binding 转发：
- **`https://r-<slug>.<domain>`**：设备专属入口；命令行 `ssh user@r-<slug>.<domain>` 经 `remote-agent ssh-proxy` 自动按四级路由连接目标 `22` 端口。
- **`https://s-<svc>.<domain>`**：设备本地服务映射。开启「同局域网自动直连」时优先探测内网直连，异地由 Worker → Relay → Agent `proxy_http.go` 透明反向代理。

---

## 4. 视频采集、硬件编码与低延迟控制管线

### 4.1 视频引擎与性能优化
- **Windows（最高 120 FPS / 25 Mbps）**：
  - 自动探测 **DXGI Desktop Duplication (`ddagrab`)** + **GPU 硬件 H.264 编码器**（`h264_nvenc` → `h264_amf` → `h264_qsv` → CPU `libx264`）；
  - 缩放采用 `fast_bilinear`，H.264 强制单 Slice 无 B 帧并按 GOP 重复 SPS/PPS；浏览器设置 `playoutDelayHint = 0`、`jitterBufferTarget = 0`。
- **macOS**：`/usr/sbin/screencapture -x -C` 搭配复用缓冲区的 JPEG 帧引擎（前端每 1 秒自动清理超过 2000ms 的不完整分片防内存驻留）；需要 60 FPS 无头/锁屏体验时一键切换 **Web VNC over WebRTC**。
- **Linux**：自动探测 X11 `DISPLAY` 与 `XAUTHORITY`，支持 `x11grab` H.264 与截图 JPEG 双引擎。
- **私有静态 `ffmpeg` 自动集成**：桌面设备首次启动无 `ffmpeg` 时静默下载并解压至 `~/.remote-agent/bin/`，无屏服务器自动跳过。

### 4.2 高优先级控制通道与坐标对齐
```mermaid
flowchart LR
    subgraph Browser["控制端浏览器"]
        Mouse["125Hz 鼠标采样 (8ms)\n点击 / 按键 / 滚轮零节流"]
        CtrlDC["SCTP DataChannel: control\n(ordered: true, priority: high)"]
        VidDC["SCTP DataChannel: video\n(unreliable, priority: low)"]
        Mouse --> CtrlDC
    end

    subgraph Agent["被控端 Agent (rtc.go)"]
        HighQ["高优队列 highInputCh (128)\n点击 / 键盘 / 快捷键 / 滚轮"]
        MoveQ["最新值槽 moveInputCh (1)\n旧移动事件自动合并丢弃"]
        Disp["抢占式输入调度协程\n始终优先排空 highInputCh"]
        OS["Win: SendInput (DPI Aware v2)\nMac: cliclick (无 AppleEvents)\nLinux: xdotool"]
        HighQ --> Disp
        MoveQ --> Disp
        Disp --> OS
    end

    CtrlDC --> HighQ
    CtrlDC --> MoveQ
```

- **Windows 4K 缩放坐标对齐**：`SetProcessDpiAwarenessContext(PER_MONITOR_AWARE_V2)` 使物理抓屏与逻辑坐标 1:1 匹配。
- **macOS 零弹窗输入注入**：全量使用 `cliclick`，移动端中文粘贴自动发送 `['meta', 'v']`（Win/Linux 发送 `['ctrl', 'v']`）。
- **防泄漏快捷键与全屏同步**：`Ctrl+Alt+H` 与 `Ctrl+Alt+Q` 在捕获阶段同时抑制 `keydown` 与对应 `keyup`，防止按键泄漏到远端主机；监听 `fullscreenchange` 保证按 `Esc` 退出全屏时 UI 状态严格同步。

---

## 5. 安全设计与权限持久化

1. **统一身份认证与最小权限票据**：
   - 控制面接入 `cf-auth` JWT SSO（Cookie + `Authorization: Bearer`，兼容 `sessionStorage` 与 `localStorage` 令牌读取）；
   - 所有中继 WebSocket 连接均使用短时效 HMAC-SHA256 签名票据（区分 `agent` / `client` / `ssh_tcp` 权限边界）。
2. **AES-256-GCM 云端加密凭据库**：
   - D1 `devices` 表以 `v1:<base64_iv>:<base64_ciphertext>` 形式加密存储用户主动保存的 VNC / SSH 凭据，仅对设备归属账号解密下发。
3. **macOS 持久化本地签名证书（更新不掉权限）**：
   - 本机钥匙串 10 年期本地代码签名证书 `CFRemote Local Signer`，安装脚本与 OTA 更新器统一重签，授权一次后跨版本永久保留「录屏」与「辅助功能」权限。
4. **Windows 无黑框静默运行**：
   - `wscript.exe start-agent.vbs` 零闪窗拉起 + 进程内 `HideDetachedConsole()`，子进程 `ffmpeg` 强制 `CREATE_NO_WINDOW`。

---

## 6. CI/CD 流水线与 HTTPS SHA-256 空闲感知 OTA

```mermaid
flowchart LR
    Tag["git push tag vX.Y.Z"] --> Verify["预检门禁\ngo vet (agent & relay)\nnpm ci && tsc --noEmit (web)"]
    Verify --> GHA["GitHub Actions\n注入 main.AgentVersion\n交叉编译 7 份零 CGO 二进制 + checksums.txt"]
    GHA --> Sync["POST /api/relays/ci-sync\n(失败记录 ::warning:: 不回滚 Release)"]
    Sync --> ECS["ECS /internal/sync-release\n同步二进制与 checksums.txt 缓存"]
    Sync --> Push["ECS /internal/push-update\n向所有在线 Agent 广播 update_agent"]
    Push --> AgentOTA["Agent updater.go\n1. HTTPS 40Mbps 下载并校验 SHA-256\n2. 执行 <tmp> version 校验可用性\n3. 空闲感知：有活跃会话则延后至空闲\n4. Mac 证书重签 + 原子替换重启"]
    Offline["离线设备上线后定期巡检\nGET /api/devices/latest-version"] --> AgentOTA
```

- **全链路完整性校验**：下载二进制前先拉取同版本 `checksums.txt`，对比本地计算的 SHA-256 摘要，不匹配立即中止并保留旧版；
- **空闲感知防打断**：正在进行远程桌面、VNC、终端或 TCP 转发的设备不会中途强杀重启，待活跃会话归零后自动执行无缝切换。

---

## 7. Cloudflare D1 核心数据表与 API 概览

### 7.1 D1 数据表
| 表名 | 核心字段与用途 |
| :--- | :--- |
| `devices` | `id`, `user_id`, `name`, `slug`, `group_name`, `secret_hash`, `os`, `arch`, `ip_local`, `public_ip`, `lan_ips_json`, `lan_port`, `ssh_port`, `has_display`, `has_vnc`, `has_rdp`, `has_ffmpeg`, `screens_json`, `vnc_creds_enc`, `ssh_creds_enc`, `agent_version`, `last_seen_at` |
| `device_port_forwards` | 内置 FRP 公网 TCP 端口映射规则（`id`, `user_id`, `device_id`, `name`, `local_host`, `local_port`, `remote_port`, `enabled`, `remark`, `created_at`, `updated_at`） |
| `pairing_codes` | 15 分钟一次性配对码（绑定 `user_id`、`group_name`、`device_slug`） |
| `relay_nodes` | 多国内 ECS 中继节点配置（`http_url`, `ws_url`, `turn_host`, `turn_port`, `relay_secret`, `turn_secret`, `is_active`） |
| `device_services` | `s-<slug>` 子域名本地服务映射（`device_id`, `slug`, `target_url`, `lan_url`, `auth_mode`, `lan_redirect`） |
| `user_settings` | 用户 EdgeNet Webhook 推送地址与订阅事件 |
| `audit_logs` | 远程连接（桌面 / 原生 VNC / 原生 RDP / SSH / 终端）、配对与部署审计日志 |

### 7.2 核心 API 端点
- **设备与会话**：`GET /api/devices`、`POST /api/devices/pair-code`、`POST /api/devices/:id/connect`、`POST /api/devices/:id/vnc-ticket`（含 WebRTC `rtc` 票据与 `ws_url`）、`POST /api/devices/:id/rdp-ticket`、`GET /api/devices/resolve-ssh`
- **内置 FRP 端口穿透**：`GET/POST /api/forwards`、`PATCH/DELETE /api/forwards/:id`、`POST /api/forwards/sync`
- **加密凭据**：`GET/PUT/DELETE /api/devices/:id/credentials`
- **OTA 升级**：`GET /api/devices/latest-version`、`POST /api/devices/push-update`
- **中继与部署**：`GET/POST /api/relays`、`POST /api/relays/:id/activate`、`POST /api/relays/ci-sync`、`POST /api/devices/ssh-deploy`
- **子服务与安装**：`GET/POST/PATCH/DELETE /api/services`、`GET /install.sh`、`GET /install.ps1`、`GET /dl/:asset`
