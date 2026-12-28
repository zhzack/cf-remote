$ErrorActionPreference = "Stop"
Push-Location (Join-Path $PSScriptRoot "web")
try {
    Write-Host "1. Checking Cloudflare Wrangler login..."
    npx wrangler whoami
    if ($LASTEXITCODE -ne 0) {
        Write-Host "Please login to Cloudflare first..."
        npx wrangler login
    }

    $wranglerCfg = Get-Content "wrangler.jsonc" -Raw
    if ($wranglerCfg -match "REPLACE_WITH_D1_DATABASE_ID") {
        Write-Host "2. Creating D1 database cf_remote_db..."
        $out = npx wrangler d1 create cf_remote_db 2>&1 | Out-String
        Write-Host $out
        if ($out -match '"database_id"\s*:\s*"([0-9a-f-]+)"' -or $out -match 'database_id\s*=\s*"([0-9a-f-]+)"') {
            $dbId = $Matches[1]
            $wranglerCfg = $wranglerCfg -replace "REPLACE_WITH_D1_DATABASE_ID", $dbId
            Set-Content -Path "wrangler.jsonc" -Value $wranglerCfg -Encoding UTF8
            Write-Host "Updated wrangler.jsonc with D1 database_id: $dbId"
        } else {
            throw "Could not parse database_id from wrangler output; please paste it into web/wrangler.jsonc manually."
        }
    }

    Write-Host "3. Applying D1 schema..."
    npx wrangler d1 execute cf_remote_db --remote --file=./d1/schema.sql

    Write-Host "4. Building and deploying Cloudflare Worker (remote.b1uegrey.xyz)..."
    npm run deploy
    Write-Host "Deploy finished! Visit https://remote.b1uegrey.xyz"
} finally {
    Pop-Location
}
