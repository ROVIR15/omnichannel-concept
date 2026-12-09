<#
  Windows-compatible task runner, mirrors Makefile targets.
  Usage: .\make.ps1 <target> [-Port 4000] [-NgrokDomain foo.ngrok-free.app]
  Run `.\make.ps1 help` for target list.
#>
param(
    [Parameter(Position = 0)][string]$Target = "help",
    [int]$Port,
    [string]$NgrokDomain
)

$ErrorActionPreference = "Stop"

function Get-DotEnvValue([string]$Key) {
    if (-not (Test-Path .env)) { return $null }
    $line = Get-Content .env | Where-Object { $_ -match "^\s*$Key\s*=" } | Select-Object -Last 1
    if (-not $line) { return $null }
    $val = ($line -split "=", 2)[1].Trim()
    return $val.Trim('"').Trim("'")
}

if (-not $Port) {
    $envPort = Get-DotEnvValue "PORT"
    $Port = if ($envPort) { [int]$envPort } else { 12301 }
}
if (-not $NgrokDomain) {
    $NgrokDomain = Get-DotEnvValue "NGROK_DOMAIN"
}

$Base = "http://localhost:$Port"
$Log  = Join-Path $env:TEMP "omnichannel-$Port.log"
$Bun  = "bun"
$Db   = "data\omnichannel.sqlite"
$Bash = "bash" # Git Bash, used for scripts/simulate.sh

function Target-Help {
    Write-Host ""
    Write-Host "  install      Install dependencies"
    Write-Host "  env          Create .env from .env.example if missing"
    Write-Host "  dev          Run with hot reload (foreground)"
    Write-Host "  start        Run once (foreground)"
    Write-Host "  bg           Run in the background, logging to a temp file"
    Write-Host "  stop         Stop the background server"
    Write-Host "  restart      Restart the background server"
    Write-Host "  logs         Tail background server logs"
    Write-Host "  sim          Fire sample webhooks at a running server (all 5 channels)"
    Write-Host "  demo         Start server, send sample traffic, open the inbox"
    Write-Host "  check        Run the capability/session-window guard checks (in-memory DB)"
    Write-Host "  typecheck    Type-check without emitting"
    Write-Host "  channels     Show per-channel capabilities from a running server"
    Write-Host "  health       Ping a running server"
    Write-Host "  tunnel       Public HTTPS URL for webhooks (ngrok)"
    Write-Host "  tunnel-url   Print the public URL of a running ngrok tunnel"
    Write-Host "  tunnel-cf    Fallback: cloudflared quick tunnel"
    Write-Host "  db-reset     Delete the SQLite database (re-seeds on next start)"
    Write-Host "  db-shell     Open a sqlite3 shell on the database"
    Write-Host "  db-dump      Show what is stored (orgs, channels, message counts)"
    Write-Host "  clean        Stop server and remove logs"
    Write-Host "  nuke         Also remove node_modules and the lockfile"
    Write-Host ""
    $source = if (Get-DotEnvValue "PORT") { ".env" } else { "default" }
    Write-Host "  PORT=$Port  (source: $source  -  override: .\make.ps1 dev -Port 4000)"
}

function Target-Install { & $Bun install }

function Target-Env {
    if (Test-Path .env) {
        Write-Host ".env already exists, leaving it alone"
    } else {
        Copy-Item .env.example .env
        Write-Host "created .env - fill in your credentials"
    }
}

function Target-Dev {
    $env:PORT = $Port
    & $Bun --watch src/index.ts
}

function Target-Start {
    $env:PORT = $Port
    & $Bun src/index.ts
}

function Stop-OnPort([int]$p) {
    $conns = Get-NetTCPConnection -LocalPort $p -ErrorAction SilentlyContinue
    if ($conns) {
        $pids = $conns | Select-Object -ExpandProperty OwningProcess -Unique
        foreach ($procId in $pids) {
            Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
        }
        Write-Host "stopped :$p"
    }
}

function Target-Stop { Stop-OnPort $Port }

function Target-Bg {
    Target-Stop
    $env:PORT = $Port
    Start-Process -FilePath $Bun -ArgumentList "src/index.ts" `
        -RedirectStandardOutput $Log -RedirectStandardError "$Log.err" -NoNewWindow
    Start-Sleep -Seconds 2
    try {
        Invoke-WebRequest -Uri "$Base/health" -UseBasicParsing -TimeoutSec 3 | Out-Null
        Write-Host "running on $Base  (logs: .\make.ps1 logs)"
    } catch {
        Write-Host "failed to start - see $Log"
        Get-Content $Log -Tail 20 -ErrorAction SilentlyContinue
        exit 1
    }
}

function Target-Restart { Target-Bg }

function Target-Logs {
    if (-not (Test-Path $Log)) { New-Item -ItemType File -Path $Log | Out-Null }
    Get-Content $Log -Wait -Tail 50
}

function Target-Sim {
    $env:BASE = $Base
    & $Bash "./scripts/simulate.sh"
}

function Target-Demo {
    Target-Bg
    Target-Sim
    Write-Host ""
    Write-Host "inbox -> $Base/"
    Start-Process $Base/
}

function Target-Check {
    $env:DB_PATH = ":memory:"
    & $Bun "scripts/check-guards.ts"
}

function Target-Typecheck { & $Bun x tsc --noEmit }

function Target-Channels {
    try {
        (Invoke-WebRequest -Uri "$Base/api/channels" -UseBasicParsing).Content
    } catch {
        Write-Host "not running on $Base"
        exit 1
    }
}

function Target-Health {
    try {
        Invoke-WebRequest -Uri "$Base/health" -UseBasicParsing | Out-Null
        Write-Host "ok"
    } catch {
        Write-Host "not running on $Base"
        exit 1
    }
}

function Target-Tunnel {
    if (-not (Get-Command ngrok -ErrorAction SilentlyContinue)) {
        Write-Host "install ngrok first: choco install ngrok  (or scoop install ngrok)"
        exit 1
    }
    Write-Host "Leave this running. Webhook URL = <public-url>/webhooks/meta"
    if ($NgrokDomain) {
        Write-Host "Using stable domain: https://$NgrokDomain"
        & ngrok http $Port --domain=$NgrokDomain
    } else {
        Write-Host "No NGROK_DOMAIN set - the URL will change on every restart."
        Write-Host "Claim a free static domain at https://dashboard.ngrok.com/domains, then set"
        Write-Host "NGROK_DOMAIN=your-name.ngrok-free.app in .env to stop re-pasting into Meta."
        & ngrok http $Port
    }
}

function Target-TunnelUrl {
    try {
        $resp = Invoke-RestMethod -Uri "http://127.0.0.1:4040/api/tunnels" -TimeoutSec 3
        if ($resp.tunnels.Count -gt 0) {
            Write-Host $resp.tunnels[0].public_url
        } else {
            Write-Host "no ngrok tunnel running"
        }
    } catch {
        Write-Host "no ngrok tunnel running"
    }
}

function Target-TunnelCf {
    if (-not (Get-Command cloudflared -ErrorAction SilentlyContinue)) {
        Write-Host "install cloudflared first: choco install cloudflared  (or scoop install cloudflared)"
        exit 1
    }
    & cloudflared tunnel --config scripts/cloudflared-quick.yml --protocol http2 --edge-ip-version 4 --url $Base
}

function Target-DbReset {
    Target-Stop
    Remove-Item -Force -ErrorAction SilentlyContinue $Db, "$Db-wal", "$Db-shm"
    Write-Host "removed $Db - it will re-seed from .env on next start"
}

function Target-DbShell { & sqlite3 $Db }

function Target-DbDump {
    & sqlite3 -header -column $Db "SELECT name AS organisation, (SELECT COUNT(*) FROM channel_accounts c WHERE c.org_id=o.id) AS channels, (SELECT COUNT(*) FROM conversations v WHERE v.org_id=o.id) AS conversations FROM organisations o;"
}

function Target-Clean {
    Target-Stop
    Remove-Item -Force -ErrorAction SilentlyContinue $Log, "$Log.err"
}

function Target-Nuke {
    Target-Clean
    Remove-Item -Recurse -Force -ErrorAction SilentlyContinue node_modules, bun.lock
    Write-Host "removed node_modules and bun.lock"
}

switch ($Target) {
    "help"        { Target-Help }
    "install"     { Target-Install }
    "env"         { Target-Env }
    "dev"         { Target-Dev }
    "start"       { Target-Start }
    "bg"          { Target-Bg }
    "stop"        { Target-Stop }
    "restart"     { Target-Restart }
    "logs"        { Target-Logs }
    "sim"         { Target-Sim }
    "demo"        { Target-Demo }
    "check"       { Target-Check }
    "typecheck"   { Target-Typecheck }
    "channels"    { Target-Channels }
    "health"      { Target-Health }
    "tunnel"      { Target-Tunnel }
    "tunnel-url"  { Target-TunnelUrl }
    "tunnel-cf"   { Target-TunnelCf }
    "db-reset"    { Target-DbReset }
    "db-shell"    { Target-DbShell }
    "db-dump"     { Target-DbDump }
    "clean"       { Target-Clean }
    "nuke"        { Target-Nuke }
    default       { Write-Host "unknown target: $Target"; Target-Help; exit 1 }
}
