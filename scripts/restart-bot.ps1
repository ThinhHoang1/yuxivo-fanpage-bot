<#
.SYNOPSIS
  Restarts the 24/7 Yuxivo Fanpage Zalo Bot Windows Scheduled Task cleanly
  so new compiled code and updated formats take effect immediately, then runs `pnpm harness`.
#>
$ErrorActionPreference = 'Continue'
$ProjectRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$TaskName = 'Yuxivo-Fanpage-Zalo-Bot-24x7'

Write-Host "1/4 Stopping scheduled task $TaskName..." -ForegroundColor Cyan
Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue

Write-Host "2/4 Terminating old bot node processes..." -ForegroundColor Cyan
Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
  Where-Object { ($_.CommandLine -match 'Yuxivo-Fanpage-Bot|fanpage-bot|dist[\\/]cli\.js|src[\\/]cli\.ts') -and $_.CommandLine -match '\bbot\b' } |
  ForEach-Object {
    Write-Host "    Stopping PID $($_.ProcessId)"
    Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
  }

Start-Sleep -Seconds 2

Write-Host "3/4 Starting scheduled task $TaskName..." -ForegroundColor Cyan
Start-ScheduledTask -TaskName $TaskName
Start-Sleep -Seconds 3
$state = (Get-ScheduledTask -TaskName $TaskName).State
Write-Host "    Task state: $state" -ForegroundColor Green

Write-Host "4/4 Running live verification harness..." -ForegroundColor Cyan
Set-Location $ProjectRoot
pnpm harness
