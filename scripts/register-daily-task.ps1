<#
.SYNOPSIS
  Đăng ký tác vụ Windows Task Scheduler chạy workflow hàng ngày từ D:\Yuxivo-Fanpage-Bot.
#>
param(
  [string]$Time = "07:30",
  [string]$TaskName = "Yuxivo-Fanpage-Daily-Workflow"
)

$ProjectRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$PnpmCmd = (Get-Command pnpm.cmd -ErrorAction SilentlyContinue).Source
if (-not $PnpmCmd) {
  $PnpmCmd = "pnpm"
}

$Action = New-ScheduledTaskAction `
  -Execute "cmd.exe" `
  -Argument "/c cd /d `"$ProjectRoot`" && `"$PnpmCmd`" daily"

$Trigger = New-ScheduledTaskTrigger -Daily -At $Time
$Settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -StartWhenAvailable

Register-ScheduledTask `
  -TaskName $TaskName `
  -Action $Action `
  -Trigger $Trigger `
  -Settings $Settings `
  -Description "Tu dong chay Yuxivo Fanpage Daily Content tai $ProjectRoot" `
  -Force

Write-Host "OK_DAILY_TASK: '$TaskName' at $Time in $ProjectRoot" -ForegroundColor Green
