# CF-Remote 需求、架构与网络设计文档

本文档完整记录 **CF-Remote** 的业务需求、三层系统架构、网络路由与 NAT 穿透策略、视频与控制性能管线、安全模型及全自动 OTA 运维体系。

---

## 1. 背景与核心需求

### 1.1 痛点与设计目标
1. **跨平台统一远控**：一套平台同时覆盖 Windows 11 桌面主机、macOS (Apple Silicon)、Linux 桌面（Ubuntu）、无头 NAS（飞牛 fnOS）及公网云服务器，支持 PC 浏览器与手机浏览器随时接入。
2. **高画质低延迟 + 原生协议互补**：
   - 浏览器内提供 **60～120 FPS WebRTC 远程桌面**，满足日常高频操作；
   - 保留系统原生协议直通能力：**macOS / Linux 原生 VNC（网页内 noVNC 直连）** 与 **Windows 原生 RDP（`cfremote://` 一键拉起 `mstsc.exe`）**，覆盖锁屏/息屏/声音/多屏需求。
3. **局域网智能加速**：控制端与被控端处于同一局域网时（即使控制端开启了代理/Clash，或处于 IPv4/IPv6 双栈环境），自动识别并走局域网千兆直连，最低 1～2ms 延迟、零公网带宽消耗。
4. **控制面与数据面彻底解耦（ECS 无状态可热替换）**：
   - 重要状态（设备、凭据、审计、中继节点、子服务映射）全部持久化在 **Cloudflare D1**；
   - 国内低配 ECS 仅作为**无状态流量中继与 TURN 节点**，更换服务器只需网页配置新节点并一键切服，所有在线设备自动重连；全部 ECS 宕机时自动降级到 **Cloudflare Durable Object** 应急接管。
5. **零手工运维与全自动 OTA**：
   - 客户端单文件零依赖、一行命令在线拉取并注册开机自启；
   - 桌面机自动静默集成私有静态 `ffmpeg`，无需用户手工装编码器；
   - GitHub Actions 发版后自动推送 OTA 热更新至所有在线设备，macOS 自动保持本地签名证书不掉权限。

---

## 2. 系统总体架构

系统分为 **控制面（Cloudflare）**、**中继面（国内 ECS）** 和 **端侧（Cross-Platform Agent）** 三层：

```mermaid
flowchart LR
    subgraph Control["1. 控制面 (Cloudflare Edge)"]
        UI["Vite + React SPA\n/session/* 独立会话路由"]
        API["Hono API Worker\n鉴权 / 票据 / 加密凭据 / 安装脚本"]
        D1[("D1 SQLite\ndevices / relay_nodes / device_services / audit_logs")]
        DO["EdgeRelay Durable Object\n应急信令中继"]
        UI --> API
        API --> D1
        API --> DO
    end

    subgraph Relay["2. 中继面 (国内无状态 ECS, ~2MB RAM)"]
        CFd["cloudflared HTTP2 隧道\n(wss://relay.<domain>)"]
        Hub["remote-relay Hub\nWSS 信令 / TCP&HTTP 隧道 / OTA 广播"]
        Turn["内置 Pion STUN/TURN\n(IPv4 UDP/TCP 3478)"]
        Cache["GitHub Release 本地镜像缓存"]
        CFd --> Hub
        Hub --- Cache
    end

    subgraph Agent["3. 被控端 (Go 零 CGO 单文件)"]
        Core["WS 守护进程\n20s Ping + 75s 超时自动重连"]
        Cap["视频引擎\nDXGI ddagrab + GPU H.264 / JPEG"]
        Inp["抢占式高优输入调度器\nDPI-Aware / cliclick"]
        Net["LAN 指纹探针 (:18799)\nssh-proxy / tcp-proxy / open-url"]
        OTA["OTA 自更新器\n校验 + 证书重签 + 原子切换"]
        Core --- Cap
        Core --- Inp
        Core --- Net
        Core --- OTA
    end

    API -- "内部控制 API\n(X-Relay-Secret)" --> CFd
    Core -- "出站 WSS 长连接" --> CFd
    UI -- "WebRTC 媒体 & DataChannel" <--> Core
    UI -. "TURN 兜底" .-> Turn
    Core -. "TURN 兜底" .-> Turn
```

### 2.1 三层职责划分
- **Cloudflare Worker (`cf-remote`)**：
  - 托管前端 SPA 与全套 REST API；
  - 校验 `cf-auth` 颁发的 SSO JWT，签发短时效 HMAC-SHA256 中继票据（`agent` / `client` / `ssh_tcp`）与 RFC 5389 TURN 临时凭据；
  - 代理下载 GitHub Releases 客户端二进制与私有静态 `ffmpeg`（`/dl/:asset`）；
  - 通过 EdgeNet（`cf-edgeNet`）的 **Service Binding (`CF_REMOTE`)** 共享根域免费泛域名 SSL，直接承接 `r-<slug>.<domain>` 设备入口与 `s-<svc>.<domain>` 子服务反代。
- **无状态国内 ECS (`remote-relay`)**：
  - 单文件 Go 程序（常驻内存约 2 MB），零数据库依赖；
  - 维护在线 Agent 连接表，转发 WebRTC SDP/ICE 信令、WSS 终端/VNC/RDP/SSH TCP 字节流、子服务 HTTP 反向代理请求与 OTA 更新指令；
  - 内置 Pion STUN/TURN 服务（监听 UDP/TCP `3478` 与中继端口段 `49152–49352`），解决国内双对称 NAT 穿透问题。
- **跨平台 Agent (`remote-agent`)**：
  - 纯 Go 零 CGO 编译为 5 个平台独立二进制（`windows/amd64`、`darwin/arm64`、`darwin/amd64`、`linux/amd64`、`linux/arm64`）；
  - 启动后向控制面换取活跃中继票据并建立出站 WSS 长连接，断网或休眠唤醒后 20～75 秒内自动重连；
  - 兼作客户端工具：`service`（后台自启管理）、`ssh-proxy`（OpenSSH ProxyCommand）、`tcp-proxy`（RDP/VNC 本地端口转发）、`open-url`（处理 `cfremote://` 协议）。

---

## 3. 网络架构与智能路由

### 3.1 国内 ECS 未备案域名拦截规避方案
国内云厂商（如阿里云 ECS）安全网关会对未备案域名的公网 `80/443` HTTP/TLS SNI 流量执行 TCP RST 拦截。平台采用 **信令与媒体分离** 策略彻底解决：
- **信令与隧道通道 (`wss://relay.<domain>`)**：ECS 上运行轻量 `cloudflared` 出站隧道（仅 ~17 MB RAM）反代本机 `127.0.0.1:8790`，完全走 Cloudflare 边缘回源，**不暴露 ECS 的 80/443 域名 SNI**；
- **媒体 STUN/TURN 通道 (`<ECS_IP>:3478`)**：WebRTC ICE 直接使用 ECS 公网 **IPv4 地址 + 端口**（无域名、无 HTTP/TLS SNI），直通国内低延迟公网带宽。

### 3.2 WebRTC 三级媒体连接路由
```mermaid
sequenceDiagram
    participant B as 浏览器 (WebRTC Client)
    participant W as Cloudflare Worker
    participant R as 国内 ECS Relay / Edge DO
    participant A as 被控端 Agent

    B->>W: POST /api/devices/:id/connect
    W-->>B: 返回 session_id + Relay WSS 票据 + TURN 临时凭据
    B->>R: WSS /ws/client?token=...
    R->>A: session_start (ICE Servers)
    B->>A: WebRTC Offer / Answer / ICE Candidates (经 Relay 转发)
    Note over B,A: ICE 连通性检查自动择优：<br/>1. 局域网 host <-> host (1-2ms, 千兆直连)<br/>2. 公网 srflx P2P 直连 (10-30ms)<br/>3. 国内 ECS TURN 加密中继 (保底 100% 连通)
    B->>B: pc.getStats() 识别命中路由 (LAN / P2P / TURN)
    B->>A: 自动应用上次保存的「内网配置」或「外网配置」
```

### 3.3 三层同局域网识别机制（防 CGNAT 误判、穿透代理与双栈 IPv6）
传统仅比对 `CF-Connecting-IP === device.public_ip` 在以下场景会失效：
1. 控制端开启了代理软件（如 Clash），导致访问 Cloudflare 的出口 IP 并非家庭宽带 IP；
2. 家庭宽带开启 IPv4/IPv6 双栈，两台设备分别走了 IPv4 与不同后缀的 IPv6 地址；
3. HTTPS 页面直接请求局域网 `http://192.168.x.x` 会被浏览器 Mixed Content 拦截。

CF-Remote 采用 **三层协同识别**：
1. **本机环回实测探针（最高精度，穿透代理）**：
   - 每个 Agent 在 `:18799` 暴露 `/_rc_lan_ping`（返回唯一 `device_id`）及**仅限环回访问**的 `http://127.0.0.1:18799/_rc_lan_probe?targets=...`；
   - 根据 W3C Secure Contexts 规范，`https://` 页面允许访问 `127.0.0.1`，由本机 Agent 绕过代理并发探测局域网内其他设备的 `device_id` 指纹，实测 RTT（如 `1ms`）精准标出「本机」与「同局域网」。
2. **服务端 IPv6 `/64` 前缀 + 双栈内网段关联（面向无 Agent 的手机端）**：
   - Worker 比对客户端 IP 与设备公网 IP 时，支持 IPv4 精确匹配及 **IPv6 前 64 位网络前缀匹配**；
   - 若同账号下任意在线设备命中了客户端公网段，自动关联该设备所在私有 `/24` 子网（如 `192.168.68.x`）内的其他双栈同网设备。
3. **WebRTC ICE 实时验证**：
   - 会话建立后读取 `pc.getStats()` 的 `selected candidate-pair`，若双方均为私有网段 `host` 候选则确认局域网直连，自动激活「内网画面配置」。

### 3.4 专属域名与子服务映射路由
通过 EdgeNet（`cf-edgeNet`）的 `CF_REMOTE` Service Binding 转发：
- **`https://r-<slug>.<domain>`**：设备专属入口，可直接打开网页 SSH / 桌面 / 终端；命令行 `ssh user@r-<slug>.<domain>` 通过 `remote-agent ssh-proxy` 先做 200ms 局域网指纹探测，命中则直连内网 `22` 端口，未命中则走 `ws/ssh-tcp` 加密隧道。
- **`https://s-<svc>.<domain>`**：设备本地服务映射。若开启「同局域网自动直连」，边缘先返回轻量化探测页检查目标局域网可达性，可达则直接跳转内网地址，异地则由 Worker → Relay → Agent `proxy_http.go` 透明反向代理本地端口。

---

## 4. 视频采集、硬件编码与低延迟控制管线

### 4.1 视频引擎与性能优化
- **Windows（最高 120 FPS / 25 Mbps）**：
  - 自动探测 **DXGI Desktop Duplication (`ddagrab`)**（零 GDI 拷贝，4K 下较 `gdigrab` 提速 **5.3×**）+ **GPU 硬件 H.264 编码器**（按 `h264_nvenc` → `h264_amf` → `h264_qsv` → CPU `libx264` 顺序自动探测）；
  - 缩放采用 `fast_bilinear`，H.264 强制单 Slice 无 B 帧（`slices=1:sliced-threads=0:bf=0`）并按 GOP 重复插入 SPS/PPS，彻底杜绝多核切片绿屏与弱网花屏；
  - 浏览器侧设置 `receiver.playoutDelayHint = 0` 与 `jitterBufferTarget = 0`，将 WebRTC 播放端抖动缓冲压至最低。
- **macOS（无多余权限弹窗）**：
  - 使用系统原生 `/usr/sbin/screencapture -x -C` 采集（附带真实鼠标光标，避免调用会扫描麦克风/摄像头的 `avfoundation`），搭配复用缓冲区的 JPEG 帧引擎；
  - 需要 60 FPS 无头/锁屏体验时，一键切换 **网页原生 VNC（Apple Screen Sharing）**。
- **Linux**：自动探测 X11 `DISPLAY` 与 `XAUTHORITY`，支持 `x11grab` H.264 与截图 JPEG 双引擎。
- **私有静态 `ffmpeg` 自动集成**：桌面设备首次启动若无 `ffmpeg`，后台静默经 Cloudflare `/dl/ffmpeg-<os>-<arch>.gz` 下载 18～28 MB 单文件压缩包并 Go 原生解压至 `~/.remote-agent/bin/`，无屏服务器自动跳过。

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

- **Windows 4K 缩放坐标对齐**：启动时调用 `SetProcessDpiAwarenessContext(PER_MONITOR_AWARE_V2)`，使 `GetSystemMetrics` 与物理抓屏分辨率（如 `3840×2160 @ 150%`）1:1 匹配，单屏直接线性映射 `0..65535`。
- **macOS 零弹窗输入注入**：通过 `system_profiler` 读取逻辑分辨率、全量使用 `cliclick` 注入鼠标/键盘/组合键，完全移除 `osascript`，杜绝「控制访达 / 系统事件」弹窗。
- **画面比例与防裁切**：前端通过 `ResizeObserver` 按远端真实帧尺寸精确计算 `完整 (fit)` / `铺满 (fill)` / `1:1 (actual)` 容器尺寸，消除上下边缘裁切并保证坐标映射像素级准确。

---

## 5. 安全设计与权限持久化

1. **统一身份认证与最小权限票据**：
   - 控制面接入 `cf-auth` JWT SSO（支持 Cookie + `Authorization: Bearer`）；
   - 所有中继 WebSocket 连接均使用短时效 HMAC-SHA256 签名票据（区分 `agent` / `client` / `ssh_tcp` 权限边界），防重放、防越权。
2. **AES-256-GCM 云端加密凭据库**：
   - D1 `devices` 表以 `v1:<base64_iv>:<base64_ciphertext>` 形式加密存储用户主动保存的 VNC / SSH 凭据（密钥经 `SHA-256` 从 Worker Secret `JWT_SECRET` 派生）；
   - 仅在设备归属用户通过认证后通过 `GET /api/devices/:id/credentials` 解密下发，支持随时覆盖或清除。
3. **macOS 持久化本地签名证书（更新不掉权限）**：
   - macOS TCC 对 ad-hoc 签名二进制按单次编译的 `cdhash` 授权，升级即失效；
   - 在本机钥匙串创建 10 年期本地代码签名证书 `CFRemote Local Signer`，安装脚本与 OTA 更新器统一使用该证书签名（Designated Requirement 绑定 `identifier + certificate root`），授权一次后跨版本升级永久保留「录屏」与「辅助功能」权限。
4. **Windows 无黑框静默运行**：
   - 后台通过 `wscript.exe start-agent.vbs` 零闪窗拉起 + 进程内 `HideDetachedConsole()` 自动脱离孤立控制台，子进程 `ffmpeg` 强制 `CREATE_NO_WINDOW`。

---

## 6. CI/CD 流水线与全自动 OTA 升级

```mermaid
flowchart LR
    Tag["git push tag vX.Y.Z"] --> GHA["GitHub Actions\n交叉编译 7 份零 CGO 二进制\n发布 GitHub Release"]
    GHA --> Sync["POST /api/relays/ci-sync\n(X-Sync-Secret 鉴权)"]
    Sync --> ECS["ECS /internal/sync-release\n拉取镜像到本地缓存"]
    Sync --> Push["ECS /internal/push-update\n向所有在线 Agent 广播 update_agent"]
    Push --> AgentOTA["Agent updater.go\n1. 下载新版并校验 version 子命令\n2. Mac 自动用持久化证书重签\n3. 原子替换并重启 (systemd/LaunchAgent/VBS)"]
    Offline["离线设备上线后\n2 分钟内 + 每 4 小时巡检\nGET /api/devices/latest-version"] --> AgentOTA
```

- **发版即全员升级**：推送 Tag 后无需人工 SSH 操作任何设备，在线设备约 10 秒内完成无感升级；
- **安全回滚保护**：新二进制下载完成后先校验文件大小并执行 `<tmp> version` 确认可运行，校验失败自动放弃并保留旧版。

---

## 7. Cloudflare D1 核心数据表与 API 概览

### 7.1 D1 数据表
| 表名 | 核心字段与用途 |
| :--- | :--- |
| `devices` | `id`, `user_id`, `name`, `slug`, `group_name`, `secret_hash`, `os`, `arch`, `ip_local`, `public_ip`, `lan_ips_json`, `lan_port`, `ssh_port`, `has_display`, `has_vnc`, `has_rdp`, `has_ffmpeg`, `screens_json`, `vnc_creds_enc`, `ssh_creds_enc`, `agent_version`, `last_seen_at` |
| `pairing_codes` | 15 分钟一次性配对码（绑定 `user_id`、`group_name`、`device_slug`） |
| `relay_nodes` | 多国内 ECS 中继节点配置（`http_url`, `ws_url`, `turn_host`, `turn_port`, `relay_secret`, `turn_secret`, `is_active`） |
| `device_services` | `s-<slug>` 子域名本地服务映射（`device_id`, `slug`, `target_url`, `lan_url`, `auth_mode`, `lan_redirect`） |
| `user_settings` | 用户 EdgeNet Webhook 推送地址与订阅事件 |
| `audit_logs` | 远程连接、配对、部署审计日志 |

### 7.2 核心 API 端点
- **设备与会话**：`GET /api/devices`、`POST /api/devices/pair-code`、`POST /api/devices/:id/connect`、`POST /api/devices/:id/vnc-ticket`、`POST /api/devices/:id/rdp-ticket`、`GET /api/devices/resolve-ssh`
- **加密凭据**：`GET/PUT/DELETE /api/devices/:id/credentials`
- **OTA 升级**：`GET /api/devices/latest-version`、`POST /api/devices/push-update`
- **中继与部署**：`GET/POST /api/relays`、`POST /api/relays/:id/activate`、`POST /api/relays/ci-sync`、`POST /api/devices/ssh-deploy`
- **子服务与安装**：`GET/POST/PATCH/DELETE /api/services`、`GET /install.sh`、`GET /install.ps1`、`GET /dl/:asset`
