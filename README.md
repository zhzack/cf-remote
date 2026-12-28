# CF-Remote · 跨平台远程桌面、专属域名 SSH 与内网服务映射平台

基于 **Cloudflare Workers + Durable Objects + D1** 控制面、**无状态可热切换国内 ECS 中继节点**、**GitHub Actions 自动构建发布** 与 **Go 跨平台零依赖单文件 Agent** 构建的个人云边协同远控系统。

## 核心能力

1. **跨平台远程桌面 + 键鼠/触控 + 终端（Win / macOS / Linux / NAS）**
   - WebRTC **局域网直连（1–2ms，自动解锁内网极速画质）** → **P2P 打洞直连** → **国内 ECS TURN 加密中继** 三级自动择优。
   - 双视频引擎：自动探测 `ffmpeg` 走 H.264 低延迟 VideoTrack；无 `ffmpeg` 时启用纯 Go 零依赖自适应 JPEG 分片引擎。
2. **零本地文件 · 一行命令自动安装 & 跨平台后台服务管理**
   - Linux / macOS：`curl -fsSL "https://remote.b1uegrey.xyz/install.sh?code=XXXXXX&service=1" | bash`
   - Windows：`irm "https://remote.b1uegrey.xyz/install.ps1?code=XXXXXX&service=1" | iex`
   - 内置 `remote-agent service install | start | stop | status | logs | remove`。
3. **网页端 SSH 一键远程部署（公网直连 + 内网 Agent 跳板）**
   - 支持密码或私钥认证（凭证仅内存瞬时使用，绝不入库/落盘），SSE 实时回显安装日志。
   - 局域网装好第 1 台设备后，可选其作为跳板直接填 `192.168.x.x` 自动部署同网段 Mac / NAS / Linux。
4. **每台设备专属域名（`r-<slug>.b1uegrey.xyz`）与网页/本机 SSH**
   - 浏览器打开 `https://r-<slug>.b1uegrey.xyz` 即可使用 **网页密码/私钥 SSH 终端**、免密本地终端或远程桌面。
   - 本机 `~/.ssh/config` 一次性配置：
     ```sshconfig
     Host r-*.b1uegrey.xyz
       ProxyCommand remote-agent ssh-proxy %h %p
     ```
     之后直接 `ssh root@r-<slug>.b1uegrey.xyz`（同局域网 200ms 指纹校验自动走内网千兆 TCP 直连，异地自动走云端 WSS 隧道）。
5. **设备本地子服务子域名映射（`s-<svc>.b1uegrey.xyz`）+ 同局域网自动直连**
   - 网页端动态给在线设备的任意本地端口（如 NAS `127.0.0.1:5666`）分配 `https://s-<svc>.b1uegrey.xyz`，支持 SSO / 访问密码 / 公开模式。
   - 同局域网通过 250ms 指纹探测防 CGNAT 误判，命中自动跳转内网高速直连。
6. **无状态 ECS 热切换 + Cloudflare Durable Object 应急信令兜底**
   - 所有重要数据永久存于 Cloudflare D1；所有多平台安装包由 GitHub Actions 自动发布至 GitHub Releases，并由 CF Worker 代理 + 活跃 ECS 双源缓存加速。
   - 换新 ECS 只需在网页新增节点、复制一条初始化脚本、点击「设为主节点」，所有在线设备 10 秒内自动无感切服；即使所有 ECS 离线，CF `EdgeRelay` Durable Object 自动接管应急 P2P 信令。
7. **EdgeNet（`cf-webhook`）生态联动**
   - 共享 `cf-auth` 单点登录与 `*.b1uegrey.xyz` 免费泛域名 SSL，支持将配对、连接审计、SSH 部署与切服事件实时推送至 EdgeNet Webhook 频道。

## 发布与构建

打 Tag 自动触发 GitHub Actions 编译发布全部 7 个平台二进制与 `checksums.txt`：
```bash
git tag v0.2.0
git push origin v0.2.0
```
