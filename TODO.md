# cf-remote 规划与待办事项 (TODO)

## 近期已完成 (v0.5.0 – v0.5.4)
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
