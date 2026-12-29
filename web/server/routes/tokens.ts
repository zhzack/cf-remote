import { Hono } from 'hono';
import { Env, UserSession, ApiTokenRow, DeviceRow, HardwareInfo } from '../types';
import { requireAuth } from '../auth';
import { randomHex, sha256Hex } from '../crypto';
import { fetchOnlineMap, parseHardwareInfo } from './devices';

export const ALLOWED_PAT_SCOPES = ['devices:read', 'devices:exec', 'creds:read'] as const;
export type PatScope = (typeof ALLOWED_PAT_SCOPES)[number];
const ALLOWED_SCOPE_SET = new Set<string>(ALLOWED_PAT_SCOPES);

export const tokensRouter = new Hono<{ Bindings: Env; Variables: { user: UserSession; token: string } }>();

function parseScopes(raw: string | null | undefined): string[] {
  return String(raw || '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => ALLOWED_SCOPE_SET.has(s));
}

function formatHardwareSummary(hw: HardwareInfo | null): string {
  if (!hw) return '—';
  const parts: string[] = [];
  if (hw.cpu_model) {
    const cores = hw.cpu_cores ? ` (${hw.cpu_cores}C)` : '';
    parts.push(`${hw.cpu_model}${cores}`);
  } else if (hw.cpu_cores) {
    parts.push(`${hw.cpu_cores}C CPU`);
  }
  if (hw.mem_total_mb > 0) {
    const memGb = Math.round((hw.mem_total_mb / 1024) * 10) / 10;
    parts.push(`${memGb}GB RAM`);
  }
  if (hw.disk_total_gb > 0) {
    parts.push(`${Math.round(hw.disk_total_gb)}GB Disk`);
  }
  if (Array.isArray(hw.gpus) && hw.gpus.length > 0) {
    const gpuNames = hw.gpus
      .map((g) => (g.vram_mb ? `${g.name} (${Math.round(g.vram_mb / 1024)}GB)` : g.name))
      .filter(Boolean);
    if (gpuNames.length > 0) parts.push(gpuNames.join(', '));
  }
  return parts.length > 0 ? parts.join(' · ') : '—';
}

function escapeMdCell(input: string): string {
  return String(input || '—').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

// 1. List user's PATs (never returns token_hash)
tokensRouter.get('/', requireAuth, async (c) => {
  const user = c.get('user');
  const res = await c.env.DB.prepare(
    `SELECT id, name, token_prefix, scopes, last_used_at, expires_at, created_at
     FROM api_tokens
     WHERE user_id = ?
     ORDER BY created_at DESC`
  )
    .bind(user.id)
    .all<Omit<ApiTokenRow, 'user_id' | 'token_hash'>>();

  const tokens = (res.results || []).map((row) => ({
    id: row.id,
    name: row.name,
    token_prefix: row.token_prefix,
    scopes: parseScopes(row.scopes),
    last_used_at: row.last_used_at || 0,
    expires_at: row.expires_at || 0,
    created_at: row.created_at,
  }));

  return c.json({ tokens });
});

// 2. Create a new Personal Access Token (PAT)
tokensRouter.post('/', requireAuth, async (c) => {
  const user = c.get('user');
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== 'object') {
    return c.json({ error: '请求体必须为 JSON 对象' }, 400);
  }

  const name = String(body.name || '').trim().slice(0, 64);
  if (!name) {
    return c.json({ error: '请填写 Token 名称' }, 400);
  }

  let scopes: string[] = ['devices:read', 'devices:exec'];
  if (body.scopes !== undefined) {
    if (!Array.isArray(body.scopes)) {
      return c.json({ error: 'scopes 必须是字符串数组' }, 400);
    }
    const cleaned: string[] = [];
    for (const s of body.scopes) {
      const val = String(s || '').trim();
      if (!ALLOWED_SCOPE_SET.has(val)) {
        return c.json(
          { error: `不支持的权限范围: ${val}，仅允许 ${ALLOWED_PAT_SCOPES.join(', ')}` },
          400
        );
      }
      if (!cleaned.includes(val)) cleaned.push(val);
    }
    if (cleaned.length === 0) {
      return c.json({ error: '请至少选择一个权限范围' }, 400);
    }
    scopes = cleaned;
  }

  const expiresDaysRaw = body.expires_days !== undefined ? Number(body.expires_days) : 0;
  if (!Number.isFinite(expiresDaysRaw) || expiresDaysRaw < 0 || expiresDaysRaw > 3650) {
    return c.json({ error: 'expires_days 必须为 0（永不过期）或 1~3650 之间的天数' }, 400);
  }

  const now = Date.now();
  const expiresAt = expiresDaysRaw > 0 ? now + Math.floor(expiresDaysRaw * 86400_000) : 0;
  const id = 'pat_' + randomHex(8);
  const rawToken = 'cfr_pat_' + randomHex(24);
  const tokenHash = await sha256Hex(rawToken);
  const tokenPrefix = rawToken.slice(0, 14) + '...';

  await c.env.DB.prepare(
    `INSERT INTO api_tokens (id, user_id, name, token_hash, token_prefix, scopes, last_used_at, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`
  )
    .bind(id, user.id, name, tokenHash, tokenPrefix, scopes.join(','), expiresAt, now)
    .run();

  return c.json({
    ok: true,
    token: rawToken,
    item: {
      id,
      name,
      token_prefix: tokenPrefix,
      scopes,
      last_used_at: 0,
      expires_at: expiresAt,
      created_at: now,
    },
  });
});

// 3. Generate a ready-to-use SKILL.md for Antigravity / Claude Code / Codex AI Agents
tokensRouter.post('/skill', requireAuth, async (c) => {
  const user = c.get('user');
  const body = await c.req.json().catch(() => ({}));
  const origin = new URL(c.req.url).origin;
  const rootDomain = c.env.ROOT_DOMAIN || 'b1uegrey.xyz';

  const rawToken = typeof body.token === 'string' ? body.token.trim() : '';
  const tokenName = typeof body.token_name === 'string' ? body.token_name.trim() : '';
  const embedToken = Boolean(body.embed_token && rawToken);

  let scopes: string[] = ['devices:read', 'devices:exec'];
  if (Array.isArray(body.scopes) && body.scopes.length > 0) {
    const valid = body.scopes
      .map((s: unknown) => String(s || '').trim())
      .filter((s: string) => ALLOWED_SCOPE_SET.has(s));
    if (valid.length > 0) scopes = Array.from(new Set(valid));
  }

  const [dbRes, onlineRes] = await Promise.all([
    c.env.DB.prepare('SELECT * FROM devices WHERE user_id = ? ORDER BY updated_at DESC')
      .bind(user.id)
      .all<DeviceRow>(),
    fetchOnlineMap(c.env, user.id, origin),
  ]);

  const rows = dbRes.results || [];
  const inventoryRows = rows.map((row) => {
    const live = onlineRes.map.get(row.id);
    const hw = parseHardwareInfo(live?.sysinfo?.hardware, row.hardware_json);
    const slug = row.slug || row.id;
    const domain = row.slug ? `r-${row.slug}.${rootDomain}` : '—';
    const ipLocal = live?.sysinfo?.ip_local || row.ip_local || '—';
    const osArch = [live?.sysinfo?.os || row.os, live?.sysinfo?.arch || row.arch].filter(Boolean).join('/') || '—';
    const status = live ? 'online' : 'offline';
    return `| ${escapeMdCell(row.name)} | \`${escapeMdCell(slug)}\` | ${escapeMdCell(osArch)} | \`${escapeMdCell(ipLocal)}\` / \`${escapeMdCell(domain)}\` | ${escapeMdCell(formatHardwareSummary(hw))} | ${status} |`;
  });

  const sampleSlug = rows[0]?.slug || rows[0]?.id || 'my-device';
  const apiBase = `${origin}/api/agent-api`;
  const hasCredsRead = scopes.includes('creds:read');

  const authSection = embedToken
    ? [
        `> ⚠️ **安全提示**：此文件已内嵌 Personal Access Token${tokenName ? `（\`${tokenName}\`）` : ''}，请仅保存在本机受保护的 Agent Skill 目录中，**切勿提交到公开 Git 仓库**。`,
        '',
        '```bash',
        `export CF_REMOTE_API_TOKEN="${rawToken}"`,
        '```',
        '',
        'Windows PowerShell：',
        '```powershell',
        `$env:CF_REMOTE_API_TOKEN = "${rawToken}"`,
        '```',
      ].join('\n')
    : [
        `使用前请在运行环境中配置环境变量 \`CF_REMOTE_API_TOKEN\`${tokenName ? `（Token 名称：\`${tokenName}\`）` : ''}：`,
        '',
        '```bash',
        'export CF_REMOTE_API_TOKEN="cfr_pat_xxxxxxxxxxxxxxxx"',
        '```',
        '',
        'Windows PowerShell：',
        '```powershell',
        '$env:CF_REMOTE_API_TOKEN = "cfr_pat_xxxxxxxxxxxxxxxx"',
        '```',
      ].join('\n');

  const tokenExprBash = embedToken ? rawToken : '$CF_REMOTE_API_TOKEN';
  const tokenExprPy = embedToken ? JSON.stringify(rawToken) : 'os.environ["CF_REMOTE_API_TOKEN"]';

  const credsEndpointDoc = hasCredsRead
    ? `
### 4. 读取设备托管凭据 (\`creds:read\`)
- \`GET ${apiBase}/devices/:id/credentials\`
- 返回该设备在 D1 加密库中保存的 \`{ ok, device_id, device_name, ssh, vnc, rdp }\` 凭据（仅在确需建立直连 SSH/RDP/VNC 时读取，禁止打印到日志或聊天中）。
`
    : '';

  const markdown = `---
name: cf-remote-fleet
description: 通过 cf-remote Agent Fleet API 查询多端设备列表、实时在线状态与硬件监控，并在任意在线设备（Windows / macOS / Linux）上远程执行 Shell 命令${hasCredsRead ? '及读取托管凭据' : ''}。当用户需要检查远端电脑状态、在指定主机上跑命令/编译/部署或排查集群问题时使用。
---

# cf-remote Fleet Agent Skill

- **API Base URL**: \`${apiBase}\`
- **Granted Scopes**: \`${scopes.join(', ')}\`
- **Device Lookup**: 所有 \`:id\` 路径参数均支持传入设备的 \`id\`、\`slug\` 或 \`name\`（不区分大小写，推荐优先使用 \`slug\`）。

## 鉴权配置

${authSection}

## 当前设备清单（生成时快照）

| 名称 | Slug | 系统/架构 | 内网 IP / 专属域名 | 硬件摘要 | 状态 |
| --- | --- | --- | --- | --- | --- |
${inventoryRows.length > 0 ? inventoryRows.join('\n') : '| （暂无已配对设备） | — | — | — | — | — |'}

> 如需获取最新在线状态与实时 CPU/内存/GPU 负载，请直接调用 \`GET /devices\`。

## API 端点参考

### 1. 列出全部设备 (\`devices:read\`)
- \`GET ${apiBase}/devices\`
- 返回所有归属当前账号的设备，包含 \`online\`、\`hardware\`（CPU/内存/磁盘/GPU/Uptime）、\`ip_local\`、\`lan_ips\`、\`domain\`、\`os\`、\`arch\` 等信息。

### 2. 查询单个设备详情 (\`devices:read\`)
- \`GET ${apiBase}/devices/:id\`
- 支持用 \`id\`、\`slug\`（如 \`${sampleSlug}\`）或 \`name\` 查询单台设备完整信息与实时硬件指标。

### 3. 远程执行命令 (\`devices:exec\`)
- \`POST ${apiBase}/devices/:id/exec\`
- JSON Body：
  \`\`\`json
  {
    "cmd": "uname -a",
    "shell": "",
    "cwd": "",
    "timeout_sec": 30
  }
  \`\`\`
- 返回：\`{ ok, device_id, device_name, stdout, stderr, exit_code, duration_ms, error? }\`。
${credsEndpointDoc}
## 快速调用示例

### curl：列出在线设备
\`\`\`bash
curl -fsSL -H "Authorization: Bearer ${tokenExprBash}" \\
  "${apiBase}/devices"
\`\`\`

### curl：在目标设备上执行命令
\`\`\`bash
curl -fsSL -X POST \\
  -H "Authorization: Bearer ${tokenExprBash}" \\
  -H "Content-Type: application/json" \\
  -d '{"cmd":"hostname && whoami","timeout_sec":30}' \\
  "${apiBase}/devices/${sampleSlug}/exec"
\`\`\`

### Python（零第三方依赖）一键执行脚本
\`\`\`python
import json, os, urllib.request

BASE = "${apiBase}"
TOKEN = ${tokenExprPy}

def call(path, body=None):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(
        f"{BASE}{path}",
        data=data,
        headers={
            "Authorization": f"Bearer {TOKEN}",
            "Content-Type": "application/json",
        },
        method="POST" if body is not None else "GET",
    )
    with urllib.request.urlopen(req, timeout=60) as resp:
        return json.loads(resp.read().decode("utf-8"))

print(call("/devices"))
print(call("/devices/${sampleSlug}/exec", {"cmd": "hostname", "timeout_sec": 30}))
\`\`\`

## 操作规范
1. 执行命令前先通过 \`GET /devices\` 确认目标设备 \`online === true\` 及操作系统类型（Windows 使用 PowerShell 语法，macOS/Linux 使用 bash/sh 语法）。
2. 长耗时任务（如构建、拉取镜像）请合理提高 \`timeout_sec\`（最大 300 秒）。
3. 严禁在输出中泄露 \`CF_REMOTE_API_TOKEN\` 或任何设备凭据。
`;

  return c.json({
    ok: true,
    filename: 'SKILL.md',
    markdown,
  });
});

// 4. Revoke / delete a PAT (strict user ownership)
tokensRouter.delete('/:id', requireAuth, async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');

  const res = await c.env.DB.prepare('DELETE FROM api_tokens WHERE id = ? AND user_id = ?')
    .bind(id, user.id)
    .run();

  if (!res.meta || res.meta.changes === 0) {
    return c.json({ error: 'Token 不存在或无权限' }, 404);
  }

  return c.json({ ok: true });
});
