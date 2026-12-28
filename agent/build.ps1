$ErrorActionPreference = "Stop"
$env:PATH = "C:\Program Files\Go\bin;" + $env:PATH
$env:GOPROXY = "https://goproxy.cn,direct"

$dist = Join-Path $PSScriptRoot "dist"
New-Item -ItemType Directory -Force -Path $dist | Out-Null

$targets = @(
    @{ GOOS = "windows"; GOARCH = "amd64"; EXT = ".exe" },
    @{ GOOS = "linux";   GOARCH = "amd64"; EXT = "" },
    @{ GOOS = "linux";   GOARCH = "arm64"; EXT = "" },
    @{ GOOS = "darwin";  GOARCH = "arm64"; EXT = "" },
    @{ GOOS = "darwin";  GOARCH = "amd64"; EXT = "" }
)

Push-Location $PSScriptRoot
try {
    foreach ($t in $targets) {
        $out = Join-Path $dist ("remote-agent-" + $t.GOOS + "-" + $t.GOARCH + $t.EXT)
        Write-Host "Building $out ..."
        $env:GOOS = $t.GOOS
        $env:GOARCH = $t.GOARCH
        $env:CGO_ENABLED = "0"
        go build -ldflags="-s -w" -o $out .
    }
    Get-ChildItem $dist | Format-Table Name, Length, LastWriteTime
} finally {
    Pop-Location
}
