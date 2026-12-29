# cf-remote 规划与待办事项 (TODO)

## 近期已完成 (v0.5.0)
- [x] **Web VNC over WebRTC DataChannel (`tcp:127.0.0.1:<port>`)**：浏览器原生 VNC 优先走 1ms 局域网 / 15ms P2P / 30ms 国内 TURN，3.5 秒超时自动无缝降级云端 WSS，HUD 实时显示当前通道。
- [x] **四级智能路由与国内 ECS 20ms 直连**：打通 `LAN 1ms → WebRTC P2P XTCP 10ms → 国内 ECS :8001/_cf_remote 20ms → CF 兜底` 全链路。
- [x] **一体化 `remote-relay` 单进程**：整合 WSS 信令、Pion STUN/TURN、内置 FRP TCP 端口穿透（支持本地磁盘持久化）与内嵌标准 `frps v0.61.1 (:7000)`，总内存 ~18–24 MB。
- [x] **HTTPS SHA-256 校验与空闲感知 OTA**：发版 CI 预检（`go vet` + `tsc --noEmit`）+ 版本注入，端侧 40 Mbps 下载校验、活跃会话延后重启。
- [x] **前端按需代码分割与生命周期加固**：`React.lazy` 懒加载重型会话/面板组件 + Vite `manualChunks` 拆分 `novnc` / `xterm` / `lucide`，修复定时器竞争、SSE 取消、本地探针退避与快捷键泄漏。

---

## 待办事项

### 1. 网页内原生 RDP（Web RDP）支持
- **目标**：在手机 / 电脑浏览器内直接打开 Windows 11 原生 RDP（支持锁屏解锁、息屏连接、多用户会话、音频与剪贴板），复用现有 Cloudflare D1 加密凭据与四级路由直连。
- **候选方案**：
  - **方案 A（推荐）**：在局域网 Linux 主机或 NAS 部署轻量 Docker `guacd`（Apache Guacamole 守护进程，~100 MB RAM），前端集成 `guacamole-common-js` Canvas，通过现有 WebRTC DataChannel / WSS 隧道或局域网直连桥接 `3389` 端口。
  - **方案 B（零后端）**：前端集成 Rust 编译的 `IronRDP` WebAssembly（~3 MB WASM），经由现有 WebRTC DataChannel 或 `ws/ssh-tcp` 隧道直连目标 `3389` 端口。
- **状态**：已记录为待办，暂不实施（当前已支持一键拉起 Windows 原生 `mstsc.exe` + 下载 `.rdp` 文件 + 内置 FRP 公网直连 + 60–120 FPS WebRTC H.264 网页桌面）。
