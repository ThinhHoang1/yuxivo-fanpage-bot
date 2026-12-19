<#
.SYNOPSIS
  Single-instance hidden runner for standalone Yuxivo Fanpage Zalo Bot (D:\Yuxivo-Fanpage-Bot).
  Prevents duplicate Zalo long-polling instances and logs output to data\bot-24x7.log.
#>
$ErrorActionPreference = 'Continue'
$ProjectRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$LogDir = Join-Path $ProjectRoot "data"
$LogFile = Join-Path $LogDir "bot-24x7.log"

if (-not (Test-Path $LogDir)) {
  New-Item -ItemType Directory -Path $LogDir -Force | Out-Null
}

# Single-instance guard: exit cleanly if bot is already running
$Existing = Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
  Where-Object { ($_.CommandLine -match 'Yuxivo-Fanpage-Bot|fanpage-bot|dist[\\/]cli\.js|src[\\/]cli\.ts') -and $_.CommandLine -match '\bbot\b' }

if ($Existing) {
  $ts = (Get-Date).ToString("yyyy-MM-dd HH:mm:ss")
  Add-Content -Path $LogFile -Value "[$ts] [Startup] Bo qua vi Yuxivo-Fanpage-Bot da dang chay (PID: $($Existing.ProcessId -join ', '))." -Encoding UTF8
  exit 0
}

Set-Location $ProjectRoot
$DistCli = Join-Path $ProjectRoot "dist\cli.js"
$ts = (Get-Date).ToString("yyyy-MM-dd HH:mm:ss")
Add-Content -Path $LogFile -Value "`n[$ts] [Startup] Khoi dong standalone Yuxivo-Fanpage-Bot tai $ProjectRoot..." -Encoding UTF8

if (Test-Path $DistCli) {
  & node.exe $DistCli bot *>> $LogFile
} else {
  $PnpmCmd = (Get-Command pnpm.cmd -ErrorAction SilentlyContinue).Source
  if (-not $PnpmCmd) { $PnpmCmd = Join-Path $env:LOCALAPPDATA "pnpm\pnpm.CMD" }
  & $PnpmCmd bot *>> $LogFile
}
