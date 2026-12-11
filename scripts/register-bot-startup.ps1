<#
.SYNOPSIS
  Đăng ký standalone Yuxivo-Fanpage-Bot chạy ngầm 24/7 mỗi khi khởi động Windows.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\scripts\register-bot-startup.ps1
#>
param(
  [string]$TaskName = "Yuxivo-Fanpage-Zalo-Bot-24x7"
)

$ProjectRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$RunnerScript = Join-Path $PSScriptRoot "run-bot-hidden.ps1"

$Action = New-ScheduledTaskAction `
  -Execute "powershell.exe" `
  -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$RunnerScript`"" `
  -WorkingDirectory $ProjectRoot

$Trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$Settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit (New-TimeSpan -Days 365) `
  -MultipleInstances IgnoreNew `
  -RestartCount 5 `
  -RestartInterval (New-TimeSpan -Minutes 2) `
  -StartWhenAvailable

Register-ScheduledTask `
  -TaskName $TaskName `
  -Action $Action `
  -Trigger $Trigger `
  -Settings $Settings `
  -Description "Chay ngam 24/7 standalone Yuxivo-Fanpage-Bot (Zalo Bot + Live Cronjob) tai $ProjectRoot." `
  -Force | Out-Null

$Task = Get-ScheduledTask -TaskName $TaskName
Write-Host "OK_REGISTERED: $($Task.TaskName) | State=$($Task.State) | Root=$ProjectRoot" -ForegroundColor Green
Write-Host "Log file: $ProjectRoot\data\bot-24x7.log" -ForegroundColor Cyan
