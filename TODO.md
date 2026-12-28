# cf-remote 待办事项 (TODO)

## 1. 网页内原生 RDP（Web RDP）支持
- **目标**：在手机 / 电脑浏览器内直接打开 Windows 11 原生 RDP（支持锁屏解锁、息屏连接、多用户会话、音频与剪贴板），复用现有 Cloudflare D1 加密凭据与局域网直连。
- **候选方案**：
  - **方案 A（推荐）**：在飞牛 NAS (`192.168.68.146`) 部署轻量 Docker `guacd`（Apache Guacamole 守护进程，~100 MB RAM），前端集成 `guacamole-common-js` Canvas，通过现有 WSS 隧道或局域网直连桥接 `3389` 端口。
  - **方案 B（零后端）**：前端集成 Rust 编译的 `IronRDP` WebAssembly（~3 MB WASM），经由现有 `ws/ssh-tcp` 隧道直连目标 `3389` 端口。
- **状态**：已记录为待办，暂不实施（当前已支持一键拉起 Windows 原生 `mstsc.exe` + 下载 `.rdp` 文件 + 60 FPS WebRTC H.264 网页桌面）。
