# cf-remote 规划与待办事项 (TODO)

## 近期已完成 (v0.5.0 – v0.6.0)
- [x] **RustDesk 级专业远控套件 (`v0.6.0`)**：
  - **双向文件传输（WebRTC `files` 独立数据通道）**：支持远程目录浏览、Windows 磁盘列表、新建文件夹、安全删除、实时 MB/s 进度下载与全画布拖拽上传至远端桌面；
  - **隐私防窥模式**：Windows 采用 `WDA_EXCLUDEFROMCAPTURE` 全屏黑幕（本地物理屏全黑，远端 DXGI 正常清晰可见，断开自动撤销）；
  - **硬件 AV1 编码 + 静止 VBR 省流 + 清晰文字锐化**：支持 `av1_amf`/`av1_nvenc`/`av1_vaapi`（IVF/OBU 直推 WebRTC AV1 轨道）、静止屏幕 QVBR/VBR 极速降码率与 High Profile + Lanczos 锐化；
  - **临时物理分辨率降级 + 自动还原**：支持 Windows 4K 临时切 1080p/720p 并保证断开自动恢复原 4K 模式；
  - **远端光标形状实时同步**：12 种 Win32 系统光标实时映射浏览器 CSS `cursor`；
  - **Windows `LocalSystem` 服务提权模式**：`remote-agent install-system-service` 通过 Session Broker + Job Object 穿透 UAC 弹窗与锁屏界面。
- [x] **外网 4K 分辨率降级与弱网自动 ABR (`v0.5.7`)**：支持 `540p/720p/1080p/1440p/原生` 一键目标分辨率、外网自动 ABR 阶梯降级与恢复、Agent 像素面积联动码率削减及网页 RDP 分辨率上限。
- [x] **Ubuntu 24.04/26.04 GNOME Wayland 原生桌面抓屏（NVENC/VA-API 60–120fps）与键鼠直通 (`v0.5.6`)**：
  - 纯 Go D-Bus (`godbus/dbus/v5`) 零 CGO 直连 `org.gnome.Mutter.RemoteDesktop` + `ScreenCast` → PipeWire → GStreamer 硬件编码（`nvh264enc` NVIDIA NVENC / `vah264enc` / `vah264lpenc` Intel VA-API / `x264enc`），彻底解决 GNOME 50 纯 Wayland 无 X11 导致的黑屏问题；
  - 同步接管 Wayland 原生绝对指针、点击、滚轮与键盘 Keysym 注入（无需 `xdotool` 或 `root /dev/uinput`），同时支撑「桌面」与「纯键鼠 KVM」。
- [x] **全平台实时音频（系统声音 + 远端麦克风）与网页 RDP 音频 (`v0.5.5`)**：
  - WebRTC 桌面新增 Pion Opus 音频轨，支持自由切换「静音 / 系统声音 / 远端麦克风 / 混合」（Windows WASAPI Loopback + DirectShow 麦克风、Linux Pulse/PipeWire、macOS AVFoundation）；
  - 网页 RDP 默认开启 `guacd` `audio/L16` 音频回传与浏览器 `AudioContext` 一键解锁。
- [x] **无画面纯键鼠 KVM 模式 (`v0.5.5`)**：支持 `/session/kvm/:id` 直达或桌面顶栏一键切换「仅键鼠」，立即停掉远端视频采集编码（0 视频带宽 / 0 编码 CPU），前端切为 PointerLock 相对触控板 + 全键盘捕获面板。
- [x] **设备详情与实时硬件监控 (`v0.5.5`)**：跨平台采集 CPU 型号/负载、RAM/磁盘占用、GPU 型号/显存与运行时长，设备详情弹窗一站式查看硬件并加密管理 SSH / RDP / VNC 账密。
- [x] **AI Agent 调度 API 与一键 Skill 生成器 (`v0.5.5`)**：新增 `api_tokens`（`cfr_pat_...` 哈希存储与权限粒度）、`/api/agent-api/*` 跨网免密命令执行引擎 (`exec_cmd` / `/internal/exec`) 与账号页一键生成标准 `SKILL.md`。
- [x] **网页端原生 RDP（Web RDP / Guacamole FreeRDP2 + 23ms WebRTC 直连）**：
  - 国内阿里云 ECS 部署轻量无状态 `guacd`（`127.0.0.1:4822`，空闲仅 ~10 MB 内存），`remote-relay` 内置 `pion/webrtc/v4` 直连 UDP (`49200-49350`) + WSS 自动兜底双模桥接。
  - 前端懒加载 `guacamole-common-js` (`guac` chunk 23.5 KB gzip) + `RemoteRDP.tsx`，支持动态分辨率自适应 (`display-update`)、双向剪贴板、自动隐藏顶栏 (`Ctrl+Alt+H`)、脱离控制 (`Ctrl+Alt+Q`)、右下角实时遥测胶囊与 Cloudflare D1 AES-256-GCM 加密 RDP 凭据库免密秒连。
  - 支持 Windows 10/11 (NLA/CredSSP) 与 Ubuntu `xrdp` / GNOME RDP，同时保留一键拉起原生 `mstsc.exe` 与 `.rdp` 下载。
- [x] **直连 IP TLS 1.3 证书钉扎 (`:8443/_cf_remote`) + 硬件 H.264 零拷贝**：
  - 全设备切入 23ms 加密直连 `:8443`（无 SNI，绕过 ICP 拦截且全链路 TLS 1.3 加密）；macOS 独立零拷贝 `ScreenCaptureKit → VideoToolbox` Helper (`cf-mac-capture`) 与 Linux NVENC/VAAPI 硬件编码就绪。
- [x] **Web VNC over WebRTC DataChannel (`tcp:127.0.0.1:<port>`)**：浏览器原生 VNC 优先走 1ms 局域网 / 15ms P2P / 30ms 国内 TURN，3.5 秒超时自动无缝降级云端 WSS，HUD 实时显示当前通道与速率/FPS。
- [x] **四级智能路由与国内 ECS 20ms 直连**：打通 `LAN 1ms → WebRTC P2P XTCP 10ms → 国内 ECS :8443 TLS 1.3 20ms → CF 兜底` 全链路。
- [x] **一体化 `remote-relay` 单进程**：整合 WSS 信令、Pion STUN/TURN、内置 FRP TCP 端口穿透（支持本地磁盘持久化）、内嵌标准 `frps v0.61.1 (:7000)` 与 Web RDP 网关。
- [x] **HTTPS SHA-256 校验与空闲感知 OTA**：发版 CI 预检（`go vet` + `tsc --noEmit`）+ 版本注入，端侧 40 Mbps 下载校验、活跃会话延后重启。
- [x] **前端按需代码分割与生命周期加固**：`React.lazy` 懒加载重型会话/面板组件 + Vite `manualChunks` 拆分 `novnc` / `guac` / `xterm` / `lucide`。

---

## 待办事项

### 1. 网页端 RDP 音频回传与多屏切换增强
- **目标**：基于现有 `guacd` 通道启用 `WebAudio` RDP 音频播放（`audio/L16`）与多显示器自由切换 / 文件拖拽传输（RDP Drive 重定向）。
- **状态**：规划中。
