import { Hono } from 'hono';
import { Env, UserSession } from '../types';
import { getActiveRelayConfig } from '../relayResolver';

export const installRouter = new Hono<{ Bindings: Env; Variables: { user: UserSession; token: string } }>();

function safeParam(v: string | undefined, maxLen = 64): string {
  return (v || '').replace(/[^a-zA-Z0-9._:@/-]/g, '').slice(0, maxLen);
}

function compareSemverTag(a: string, b: string): number {
  const pa = a.replace(/^v/i, '').split('.').map((x) => parseInt(x, 10) || 0);
  const pb = b.replace(/^v/i, '').split('.').map((x) => parseInt(x, 10) || 0);
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const va = pa[i] || 0;
    const vb = pb[i] || 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
}

let cachedLatestTag = '';
let cachedLatestRepo = '';
let cachedLatestAt = 0;
const LATEST_TAG_CACHE_TTL_MS = 60_000;

async function resolveLatestTag(repo: string): Promise<string> {
  if (cachedLatestTag && cachedLatestRepo === repo && Date.now() - cachedLatestAt < LATEST_TAG_CACHE_TTL_MS) {
    return cachedLatestTag;
  }
  try {
    const latestProbe = await fetch(`https://github.com/${repo}/releases/latest`, {
      headers: { 'User-Agent': 'cf-remote-worker/0.4' },
      redirect: 'manual',
    });
    const loc = latestProbe.headers.get('location') || '';
    const m = loc.match(/\/releases\/tag\/([^/?#]+)/);
    if (m && m[1]) {
      cachedLatestTag = m[1];
      cachedLatestRepo = repo;
      cachedLatestAt = Date.now();
      return cachedLatestTag;
    }
  } catch {}
  return cachedLatestRepo === repo ? cachedLatestTag : '';
}

// Dual-source binary download: try active domestic ECS cache first, fallback to GitHub Releases with CF Edge Cache
const FFMPEG_STATIC_MAP: Record<string, string> = {
  'ffmpeg-windows-amd64.gz': 'ffmpeg-win32-x64.gz',
  'ffmpeg-darwin-arm64.gz': 'ffmpeg-darwin-arm64.gz',
  'ffmpeg-darwin-amd64.gz': 'ffmpeg-darwin-x64.gz',
  'ffmpeg-linux-amd64.gz': 'ffmpeg-linux-x64.gz',
  'ffmpeg-linux-arm64.gz': 'ffmpeg-linux-arm64.gz',
};

// Edge proxy for domestic ECS ReleaseCache to pull GitHub Release assets without domestic GitHub TLS EOF
installRouter.get('/dl-gh/:tag/:asset', async (c) => {
  const tag = safeParam(c.req.param('tag'), 40);
  const asset = safeParam(c.req.param('asset'), 80);
  if (!tag || !asset || asset.includes('..') || asset.includes('/')) {
    return c.text('Invalid params', 400);
  }
  const repo = c.env.GITHUB_REPO || 'zhzack/cf-remote';
  const ghUrl =
    tag === 'latest'
      ? `https://github.com/${repo}/releases/latest/download/${encodeURIComponent(asset)}`
      : `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(asset)}`;
  const resp = await fetch(ghUrl, {
    headers: { 'User-Agent': 'cf-remote-worker/0.4' },
    redirect: 'follow',
  });
  if (!resp.ok) {
    return c.text(`GitHub asset not found (${resp.status})`, resp.status as any);
  }
  const headers = new Headers(resp.headers);
  headers.set('Cache-Control', 'public, max-age=1800');
  headers.set('Content-Disposition', `attachment; filename="${asset}"`);
  return new Response(resp.body, { status: 200, headers });
});

installRouter.get('/dl/:asset', async (c) => {
  const asset = safeParam(c.req.param('asset'), 80);
  if (!asset || asset.includes('..') || asset.includes('/')) {
    return c.text('Invalid asset', 400);
  }

  // Built-in auto-managed static FFmpeg runtime proxy (single gzipped static binary per OS/Arch)
  if (FFMPEG_STATIC_MAP[asset]) {
    const upstream = `https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1/${FFMPEG_STATIC_MAP[asset]}`;
    const resp = await fetch(upstream, {
      headers: { 'User-Agent': 'cf-remote-worker/0.2' },
      redirect: 'follow',
    });
    if (!resp.ok) {
      return c.text(`FFmpeg runtime fetch failed (${resp.status})`, 502);
    }
    const headers = new Headers(resp.headers);
    headers.set('Cache-Control', 'public, max-age=86400');
    headers.set('Content-Disposition', `attachment; filename="${asset}"`);
    return new Response(resp.body, { status: 200, headers });
  }

  const origin = new URL(c.req.url).origin;
  const relay = await getActiveRelayConfig(c.env, origin);
  const repo = c.env.GITHUB_REPO || 'zhzack/cf-remote';
  const wantTag = safeParam(c.req.query('tag'), 40);

  // Resolve latest GitHub release tag (60s in-memory cache) to avoid serving a stale ECS cache
  const latestTag = wantTag || (await resolveLatestTag(repo));

  // 1. Prefer domestic direct ECS cache (~5 MB/s inside China, bypassing slow overseas cloudflared!)
  if (!relay.isFallbackDO && relay.httpUrl.startsWith('http')) {
    try {
      const controller = new AbortController();
      const t = setTimeout(() => controller.abort(), 3000);
      const hResp = await fetch(`${relay.httpUrl}/health`, { signal: controller.signal });
      clearTimeout(t);
      if (hResp.ok) {
        const hData: any = await hResp.json().catch(() => ({}));
        const files: string[] = Array.isArray(hData?.cached_files) ? hData.cached_files : [];
        const cachedTag = String(hData?.cached_tag || '').trim();
        const isUpToDate = !latestTag || !cachedTag || compareSemverTag(cachedTag, latestTag) >= 0;
        if (files.includes(asset) && isUpToDate) {
          const dlBase = relay.directHttpUrl || relay.httpUrl;
          return c.redirect(`${dlBase}/dl/${encodeURIComponent(asset)}`, 302);
        }
      }
    } catch {}
  }

  // 2. Fallback: stream exact release asset from GitHub Releases via Cloudflare Edge
  const ghUrl = latestTag
    ? `https://github.com/${repo}/releases/download/${encodeURIComponent(latestTag)}/${encodeURIComponent(asset)}`
    : `https://github.com/${repo}/releases/latest/download/${encodeURIComponent(asset)}`;
  const resp = await fetch(ghUrl, {
    headers: { 'User-Agent': 'cf-remote-worker/0.4' },
    redirect: 'follow',
  });

  if (!resp.ok) {
    return c.text(`Asset not found on GitHub Releases (${resp.status}). Please trigger a release tag first.`, 404);
  }

  const headers = new Headers(resp.headers);
  headers.set('Cache-Control', 'public, max-age=1800');
  headers.set('Content-Disposition', `attachment; filename="${asset}"`);
  return new Response(resp.body, { status: 200, headers });
});

// One-line Linux / macOS auto-installer script
installRouter.get('/install.sh', async (c) => {
  const origin = new URL(c.req.url).origin;
  const repo = c.env.GITHUB_REPO || 'zhzack/cf-remote';
  const latestTag = safeParam(await resolveLatestTag(repo), 40) || 'latest';
  const code = safeParam(c.req.query('code'), 16);
  const name = safeParam(c.req.query('name'), 48);
  const slug = safeParam(c.req.query('slug'), 32);
  const asService = c.req.query('service') === '1' || c.req.query('autostart') === '1';

  const nameFlag = name ? `-name "${name}"` : '';
  const slugFlag = slug ? `-slug "${slug}"` : '';
  const tagQuery = latestTag !== 'latest' ? `?tag=${encodeURIComponent(latestTag)}` : '';

  const script = `#!/usr/bin/env bash
set -euo pipefail

CONTROL_URL="${origin}"
RELEASE_TAG="${latestTag}"
PAIR_CODE="${code}"
AS_SERVICE="${asService ? '1' : '0'}"

OS_RAW="$(uname -s | tr '[:upper:]' '[:lower:]')"
ARCH_RAW="$(uname -m)"

case "$OS_RAW" in
  linux*)  OS="linux" ;;
  darwin*) OS="darwin" ;;
  *) echo "[ERROR] Unsupported OS: $OS_RAW"; exit 1 ;;
esac

case "$ARCH_RAW" in
  x86_64|amd64)  ARCH="amd64" ;;
  aarch64|arm64) ARCH="arm64" ;;
  *) echo "[ERROR] Unsupported Arch: $ARCH_RAW"; exit 1 ;;
esac

ASSET="remote-agent-\${OS}-\${ARCH}"
if [ "$(id -u)" -eq 0 ] && [ "$OS" = "linux" ]; then
  BIN_DIR="/usr/local/bin"
else
  BIN_DIR="$HOME/.local/bin"
fi
mkdir -p "$BIN_DIR"
BIN_PATH="\${BIN_DIR}/remote-agent"

echo "[cf-remote] Downloading \${ASSET} from \${CONTROL_URL}/dl/\${ASSET}${tagQuery} ..."
TMP_FILE="\${BIN_PATH}.tmp"
CHECKSUMS_FILE="\${BIN_PATH}.checksums.tmp"
trap 'rm -f "$TMP_FILE" "$CHECKSUMS_FILE"' EXIT
curl -fSL "\${CONTROL_URL}/dl/\${ASSET}${tagQuery}" -o "$TMP_FILE"

if command -v sha256sum >/dev/null 2>&1 || command -v shasum >/dev/null 2>&1; then
  if curl -fsSL "\${CONTROL_URL}/dl-gh/\${RELEASE_TAG}/checksums.txt" -o "$CHECKSUMS_FILE" || curl -fsSL "\${CONTROL_URL}/dl/checksums.txt" -o "$CHECKSUMS_FILE"; then
    EXPECTED_SHA="$(awk -v f="\${ASSET}" '$2 == f || $2 == ("*" f) { print tolower($1); exit }' "$CHECKSUMS_FILE")"
    if [ -n "$EXPECTED_SHA" ]; then
      if command -v sha256sum >/dev/null 2>&1; then
        ACTUAL_SHA="$(sha256sum "$TMP_FILE" | awk '{print tolower($1)}')"
      else
        ACTUAL_SHA="$(shasum -a 256 "$TMP_FILE" | awk '{print tolower($1)}')"
      fi
      if [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then
        echo "[ERROR] SHA-256 mismatch for \${ASSET}! expected=\${EXPECTED_SHA} actual=\${ACTUAL_SHA}" >&2
        exit 1
      fi
      echo "[cf-remote] SHA-256 verified (\${ACTUAL_SHA})"
    fi
  fi
fi
rm -f "$CHECKSUMS_FILE"

chmod +x "$TMP_FILE"
mv "$TMP_FILE" "$BIN_PATH"
trap - EXIT
if [ "$OS" = "darwin" ]; then
  if security find-identity -p codesigning "$HOME/Library/Keychains/login.keychain-db" 2>/dev/null | grep -q "CFRemote Local Signer"; then
    codesign --force --sign "CFRemote Local Signer" --identifier xyz.b1uegrey.cf-remote-agent "$BIN_PATH" 2>/dev/null || true
    echo "[cf-remote] Signed with persistent CFRemote Local Signer certificate (preserves Screen Recording permission)"
  else
    codesign --force --sign - --identifier xyz.b1uegrey.cf-remote-agent "$BIN_PATH" 2>/dev/null || true
  fi
fi
echo "[cf-remote] Installed binary to \${BIN_PATH}"

if [ -n "$PAIR_CODE" ]; then
  echo "[cf-remote] Pairing device with code \${PAIR_CODE} ..."
  "$BIN_PATH" -control "$CONTROL_URL" -pair "$PAIR_CODE" -pair-only ${nameFlag} ${slugFlag}
fi

if [ "$AS_SERVICE" = "1" ]; then
  echo "[cf-remote] Registering and starting background service..."
  "$BIN_PATH" service install || {
    echo "[cf-remote] System service unavailable, starting in background via nohup..."
    nohup "$BIN_PATH" > "$HOME/.remote-agent/agent.log" 2>&1 &
  }
  echo "[cf-remote] Done! Manage with: \${BIN_PATH} service status|logs|stop|remove"
else
  echo "[cf-remote] Starting agent in foreground (Press Ctrl+C to stop)..."
  exec "$BIN_PATH"
fi
`;

  return new Response(script, {
    headers: {
      'Content-Type': 'text/x-shellscript; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
});

// One-line Windows PowerShell auto-installer script
installRouter.get('/install.ps1', async (c) => {
  const origin = new URL(c.req.url).origin;
  const repo = c.env.GITHUB_REPO || 'zhzack/cf-remote';
  const latestTag = safeParam(await resolveLatestTag(repo), 40) || 'latest';
  const code = safeParam(c.req.query('code'), 16);
  const name = safeParam(c.req.query('name'), 48);
  const slug = safeParam(c.req.query('slug'), 32);
  const asService = c.req.query('service') === '1' || c.req.query('autostart') === '1';
  const tagQuery = latestTag !== 'latest' ? `?tag=${encodeURIComponent(latestTag)}` : '';

  const script = `$ErrorActionPreference = "Stop"
$ControlUrl = "${origin}"
$ReleaseTag = "${latestTag}"
$PairCode = "${code}"
$AsService = ${asService ? '$true' : '$false'}

$InstallDir = Join-Path $env:LOCALAPPDATA "CFRemote"
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
$BinPath = Join-Path $InstallDir "remote-agent.exe"
$TmpPath = Join-Path $InstallDir "remote-agent.exe.tmp"
$AssetName = "remote-agent-windows-amd64.exe"

Write-Host "[cf-remote] Downloading $AssetName ..." -ForegroundColor Cyan
Invoke-WebRequest -Uri "$ControlUrl/dl/$AssetName${tagQuery}" -OutFile $TmpPath -UseBasicParsing

if (Get-Command Get-FileHash -ErrorAction SilentlyContinue) {
  $ChecksumsText = ""
  try {
    $ChecksumsText = (Invoke-WebRequest -Uri "$ControlUrl/dl-gh/$ReleaseTag/checksums.txt" -UseBasicParsing).Content
  } catch {
    try {
      $ChecksumsText = (Invoke-WebRequest -Uri "$ControlUrl/dl/checksums.txt" -UseBasicParsing).Content
    } catch {}
  }
  if ($ChecksumsText) {
    $ExpectedSha = ""
    foreach ($Line in ($ChecksumsText -split "\`r?\`n")) {
      if ($Line -match '^([0-9a-fA-F]{64})\\s+\\*?(.+)$' -and $Matches[2].Trim() -eq $AssetName) {
        $ExpectedSha = $Matches[1].ToLowerInvariant()
        break
      }
    }
    if ($ExpectedSha) {
      $ActualSha = (Get-FileHash -Path $TmpPath -Algorithm SHA256).Hash.ToLowerInvariant()
      if ($ActualSha -ne $ExpectedSha) {
        Remove-Item -Path $TmpPath -Force -ErrorAction SilentlyContinue
        throw "SHA-256 mismatch for $AssetName (expected $ExpectedSha, got $ActualSha)"
      }
      Write-Host "[cf-remote] SHA-256 verified ($ActualSha)" -ForegroundColor Green
    }
  }
}

Stop-Process -Name "remote-agent" -Force -ErrorAction SilentlyContinue
Move-Item -Path $TmpPath -Destination $BinPath -Force
Write-Host "[cf-remote] Installed to $BinPath" -ForegroundColor Green

# Ensure InstallDir is in User PATH so 'remote-agent tcp-proxy / ssh-proxy' works directly in any terminal
$UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
if (-not ($UserPath -split ';' | Where-Object { $_ -ieq $InstallDir })) {
  $NextPath = if ($UserPath) { "$UserPath;$InstallDir" } else { $InstallDir }
  [Environment]::SetEnvironmentVariable("Path", $NextPath, "User")
  $env:Path = "$env:Path;$InstallDir"
  Write-Host "[cf-remote] Added $InstallDir to User PATH" -ForegroundColor Green
}

# Register cfremote:// URI handler in HKCU so clicking '原生RDP' in Web console opens native mstsc.exe directly
New-Item -Path "HKCU:\\Software\\Classes\\cfremote" -Force | Out-Null
Set-ItemProperty -Path "HKCU:\\Software\\Classes\\cfremote" -Name "(Default)" -Value "URL:CF-Remote Native Protocol"
Set-ItemProperty -Path "HKCU:\\Software\\Classes\\cfremote" -Name "URL Protocol" -Value ""
New-Item -Path "HKCU:\\Software\\Classes\\cfremote\\shell\\open\\command" -Force | Out-Null
Set-ItemProperty -Path "HKCU:\\Software\\Classes\\cfremote\\shell\\open\\command" -Name "(Default)" -Value "\`"$BinPath\`" open-url \`"%1\`""
Write-Host "[cf-remote] Registered cfremote:// native RDP protocol handler" -ForegroundColor Green

if ($PairCode) {
  Write-Host "[cf-remote] Pairing with code $PairCode ..." -ForegroundColor Cyan
  & $BinPath -control $ControlUrl -pair $PairCode -pair-only ${name ? `-name "${name}"` : ''} ${slug ? `-slug "${slug}"` : ''}
  if ($LASTEXITCODE -ne 0) { throw "Pairing failed" }
}

if ($AsService) {
  Write-Host "[cf-remote] Registering interactive user-session background startup..." -ForegroundColor Cyan
  & $BinPath service install
  if ($LASTEXITCODE -ne 0) {
    Write-Host "[cf-remote] Falling back to hidden HKCU Run startup (no Admin required, zero console window)..." -ForegroundColor Yellow
    $CfgPath = Join-Path $env:USERPROFILE ".remote-agent\\config.json"
    $VbsPath = Join-Path $InstallDir "start-agent.vbs"
    Set-Content -Path $VbsPath -Value "CreateObject(\`"WScript.Shell\`").Run \`"\`"$BinPath\`" -config \`"$CfgPath\`"\`", 0, False" -Encoding ASCII
    Set-ItemProperty -Path "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run" -Name "CFRemoteAgent" -Value "wscript.exe \`"$VbsPath\`""
    Start-Process -FilePath "wscript.exe" -ArgumentList "\`"$VbsPath\`"" -WorkingDirectory $InstallDir -WindowStyle Hidden
  }
  Write-Host "[cf-remote] Done! Agent is now running in background." -ForegroundColor Green
} else {
  Write-Host "[cf-remote] Starting agent in foreground..." -ForegroundColor Green
  & $BinPath
}
`;

  return new Response(script, {
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
});

// One-click new ECS Relay node bootstrapper (stateless migration!)
installRouter.get('/install-relay.sh', async (c) => {
  const origin = new URL(c.req.url).origin;
  const repo = c.env.GITHUB_REPO || 'zhzack/cf-remote';
  const latestTag = safeParam(await resolveLatestTag(repo), 40) || 'latest';
  const relaySecret = safeParam(c.req.query('relay_secret'), 96);
  const turnSecret = safeParam(c.req.query('turn_secret'), 96);
  const publicIp = safeParam(c.req.query('public_ip'), 64);
  const turnRealm = safeParam(c.req.query('realm') || 'relay.b1uegrey.xyz', 64);
  const turnPort = safeParam(c.req.query('turn_port') || '3478', 8);
  const frpPort = safeParam(c.req.query('frp_port') || '7000', 8);
  const frpToken = safeParam(c.req.query('frp_token'), 96);
  const tagQuery = latestTag !== 'latest' ? `?tag=${encodeURIComponent(latestTag)}` : '';

  const script = `#!/usr/bin/env bash
set -euo pipefail

CONTROL_URL="${origin}"
RELEASE_TAG="${latestTag}"

ARCH_RAW="$(uname -m)"
case "$ARCH_RAW" in
  x86_64|amd64)  ARCH="amd64" ;;
  aarch64|arm64) ARCH="arm64" ;;
  *) echo "[ERROR] Unsupported arch: $ARCH_RAW"; exit 1 ;;
esac

mkdir -p /opt/remote-relay/downloads
ASSET="remote-relay-linux-\${ARCH}"
BIN_URL="\${CONTROL_URL}/dl/\${ASSET}${tagQuery}"
TMP_BIN="/opt/remote-relay/remote-relay.tmp"
CHECKSUMS_FILE="/opt/remote-relay/checksums.tmp"
trap 'rm -f "$TMP_BIN" "$CHECKSUMS_FILE"' EXIT

echo "[cf-remote-relay] Downloading \${ASSET} ..."
systemctl stop remote-relay 2>/dev/null || true
curl -fSL "$BIN_URL" -o "$TMP_BIN"

if command -v sha256sum >/dev/null 2>&1 || command -v shasum >/dev/null 2>&1; then
  if curl -fsSL "\${CONTROL_URL}/dl-gh/\${RELEASE_TAG}/checksums.txt" -o "$CHECKSUMS_FILE" || curl -fsSL "\${CONTROL_URL}/dl/checksums.txt" -o "$CHECKSUMS_FILE"; then
    EXPECTED_SHA="$(awk -v f="\${ASSET}" '$2 == f || $2 == ("*" f) { print tolower($1); exit }' "$CHECKSUMS_FILE")"
    if [ -n "$EXPECTED_SHA" ]; then
      if command -v sha256sum >/dev/null 2>&1; then
        ACTUAL_SHA="$(sha256sum "$TMP_BIN" | awk '{print tolower($1)}')"
      else
        ACTUAL_SHA="$(shasum -a 256 "$TMP_BIN" | awk '{print tolower($1)}')"
      fi
      if [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then
        echo "[ERROR] SHA-256 mismatch for \${ASSET}! expected=\${EXPECTED_SHA} actual=\${ACTUAL_SHA}" >&2
        exit 1
      fi
      echo "[cf-remote-relay] SHA-256 verified (\${ACTUAL_SHA})"
    fi
  fi
fi
rm -f "$CHECKSUMS_FILE"

chmod +x "$TMP_BIN"
mv "$TMP_BIN" /opt/remote-relay/remote-relay
trap - EXIT

DETECTED_IP="${publicIp}"
if [ -z "$DETECTED_IP" ]; then
  DETECTED_IP="$(curl -fsSL https://api.ipify.org || hostname -I | awk '{print $1}')"
fi

cat > /opt/remote-relay/relay.env <<EOF
LISTEN_ADDR=127.0.0.1:8790
PUBLIC_IP=\${DETECTED_IP}
TURN_PORT=${turnPort}
TURN_REALM=${turnRealm}
TURN_MIN_PORT=49152
TURN_MAX_PORT=49352
DOWNLOAD_DIR=/opt/remote-relay/downloads
GITHUB_REPO=${repo}
RELAY_SECRET=${relaySecret || 'CHANGE_ME_RELAY_SECRET'}
TURN_SECRET=${turnSecret || 'CHANGE_ME_TURN_SECRET'}
FRP_BIND_PORT=${frpPort}
FRP_AUTH_TOKEN=${frpToken || relaySecret || 'CHANGE_ME_FRP_TOKEN'}
EOF
chmod 600 /opt/remote-relay/relay.env

cat > /etc/systemd/system/remote-relay.service <<'EOF'
[Unit]
Description=CF-Remote Stateless Signaling, TURN & Embedded FRPS Relay
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/opt/remote-relay
EnvironmentFile=/opt/remote-relay/relay.env
ExecStart=/opt/remote-relay/remote-relay
Restart=always
RestartSec=3
LimitNOFILE=65535
MemoryMax=192M

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now remote-relay

# Install stateless localhost-only guacd 1.6.0 (RDPEGFX for Windows 11 & Ubuntu 24.04 GNOME RDP)
if command -v docker >/dev/null 2>&1; then
  systemctl start docker 2>/dev/null || true
  GUACD_IMG=""
  for cand in "guacamole/guacd:1.6.0" "docker.m.daocloud.io/guacamole/guacd:1.6.0" "docker.1ms.run/guacamole/guacd:1.6.0"; do
    if timeout 90 docker pull "$cand" >/dev/null 2>&1; then
      GUACD_IMG="$cand"
      break
    fi
  done
  if [ -n "$GUACD_IMG" ]; then
    systemctl disable --now guacd 2>/dev/null || true
    docker rm -f cf-guacd 2>/dev/null || true
    docker run -d --name cf-guacd --restart unless-stopped \
      --network host --memory 256m \
      --entrypoint /opt/guacamole/sbin/guacd \
      "$GUACD_IMG" -b 127.0.0.1 -l 4822 -f >/dev/null 2>&1 || true
  fi
elif command -v apt-get >/dev/null 2>&1; then
  DEBIAN_FRONTEND=noninteractive apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq guacd libguac-client-rdp0 || true
  mkdir -p /etc/guacamole
  printf "[server]\nbind_host = 127.0.0.1\nbind_port = 4822\n" > /etc/guacamole/guacd.conf
  systemctl enable --now guacd 2>/dev/null || true
fi
sleep 1
echo "[cf-remote-relay] Health check:"
curl -s http://127.0.0.1:8790/health
echo ""
echo "[cf-remote-relay] Ready! Expose 127.0.0.1:8790 via Nginx HTTPS or cloudflared tunnel, then activate this node in https://remote.b1uegrey.xyz"
`;

  return new Response(script, {
    headers: {
      'Content-Type': 'text/x-shellscript; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
});
