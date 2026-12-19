<#
.SYNOPSIS
  Detached self-restart helper invoked by Zalo Bot (`[[RESTART_BOT]]` / `/restart`).
  Waits briefly for the outgoing Zalo confirmation to flush, kills old bot node processes,
  and starts the 24/7 bot task (or hidden launcher) cleanly in ~4 seconds.
#>
$ErrorActionPreference = 'Continue'
$ProjectRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$TaskName = 'Yuxivo-Fanpage-Zalo-Bot-24x7'

Start-Sleep -Seconds 2

# IMPORTANT: Do NOT call Stop-ScheduledTask here when invoked from inside the scheduled task's Job Object,
# because Windows terminates the entire Job Object (killing this restart script before Start-ScheduledTask runs!).
# Stopping only the old node.exe bot process lets the previous run-bot-hidden.ps1 exit cleanly on its own.
Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
  Where-Object { ($_.CommandLine -match 'Yuxivo-Fanpage-Bot|fanpage-bot|dist[\\/]cli\.js|src[\\/]cli\.ts|tsx') -and $_.CommandLine -match '\bbot\b' } |
  ForEach-Object {
    Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
  }

Start-Sleep -Seconds 3

$startedTask = $false
try {
  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($task) {
    Start-ScheduledTask -TaskName $TaskName -ErrorAction Stop
    Start-Sleep -Seconds 2
    $runningNode = Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
      Where-Object { ($_.CommandLine -match 'Yuxivo-Fanpage-Bot|fanpage-bot|dist[\\/]cli\.js|src[\\/]cli\.ts') -and $_.CommandLine -match '\bbot\b' }
    if ($runningNode) {
      $startedTask = $true
    }
  }
} catch {}

if (-not $startedTask) {
  $hiddenScript = Join-Path $PSScriptRoot 'run-bot-hidden.ps1'
  if (Test-Path $hiddenScript) {
    Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', $hiddenScript) -WorkingDirectory $ProjectRoot -WindowStyle Hidden
  } else {
    Start-Process -FilePath 'node.exe' -ArgumentList @('dist/cli.js', 'bot') -WorkingDirectory $ProjectRoot -WindowStyle Hidden
  }
}
