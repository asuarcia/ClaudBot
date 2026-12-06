# One-time setup for the CPU temperature on the System widget. Asks for admin.
#
# Windows only lets a kernel driver read a Ryzen's temperature, so this installs:
#   - PawnIO, the signed driver LibreHardwareMonitor uses (via winget)
#   - LibreHardwareMonitor's library, pinned to one release and checked by hash
#   - a scheduled task that writes one number to a file
# Everything lives in C:\Program Files\Claudbot Sensors: the task runs as SYSTEM, so
# its files must not be somewhere an ordinary program can edit.
#
#   powershell -ExecutionPolicy Bypass -File widgets\cpu-temp\setup.ps1 [-Uninstall]
param([switch]$Uninstall)
$ErrorActionPreference = 'Stop'
$dir = Join-Path $env:ProgramFiles 'Claudbot Sensors'
$task = 'Claudbot CPU temperature'
$url = 'https://github.com/LibreHardwareMonitor/LibreHardwareMonitor/releases/download/v0.9.6/LibreHardwareMonitor.zip'
$sha = '086d9f1b5a99e643edc2cfaaac16051685b551e4c5ac0b32a57c58c0e529c001'

$me = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
if (-not $me.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  $a = "-NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`"" + $(if ($Uninstall) { ' -Uninstall' })
  Start-Process powershell.exe -Verb RunAs -ArgumentList $a
  return
}

try {
  if (Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue) {
    Stop-ScheduledTask -TaskName $task
    Unregister-ScheduledTask -TaskName $task -Confirm:$false
    Start-Sleep 2
  }
  if ($Uninstall) {
    if (Test-Path $dir) { Remove-Item -Recurse -Force $dir }
    Write-Host 'Removed. PawnIO is still installed; uninstall it from Windows Settings if nothing else uses it.'
    return
  }

  Write-Host '1/3  PawnIO driver'
  winget install --id namazso.PawnIO --exact --accept-source-agreements --accept-package-agreements
  # winget also returns an error code when it is already installed; the reading below is the real test.

  Write-Host '2/3  LibreHardwareMonitor library'
  New-Item -ItemType Directory -Force $dir | Out-Null
  $zip = Join-Path $dir 'lhm.zip'
  [Net.ServicePointManager]::SecurityProtocol = 'Tls12'
  Invoke-WebRequest $url -OutFile $zip -UseBasicParsing
  if ((Get-FileHash $zip -Algorithm SHA256).Hash -ne $sha) { Remove-Item $zip; throw 'The download does not match its expected hash. Nothing was set up.' }
  Expand-Archive -Force $zip $dir
  Remove-Item $zip
  Copy-Item -Force (Join-Path $PSScriptRoot 'reader.ps1') $dir

  Write-Host '3/3  Background task'
  $ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $action = New-ScheduledTaskAction -Execute $ps -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$dir\reader.ps1`""
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
  Register-ScheduledTask -TaskName $task -Action $action -Settings $settings -Trigger (New-ScheduledTaskTrigger -AtStartup) `
    -Principal (New-ScheduledTaskPrincipal -UserId 'SYSTEM' -RunLevel Highest) | Out-Null
  Start-ScheduledTask -TaskName $task

  $file = Join-Path $dir 'cpu-temp.txt'
  for ($i = 0; $i -lt 20 -and -not (Test-Path $file); $i++) { Start-Sleep 1 }
  if (Test-Path $file) { Write-Host "Working: CPU is at $(Get-Content $file) C. The widget picks it up in a few seconds." -ForegroundColor Green }
  else {
    Write-Host 'No reading yet. This is what the sensor library sees:' -ForegroundColor Yellow
    & $ps -NoProfile -ExecutionPolicy Bypass -File "$dir\reader.ps1" -Once
    Write-Host 'If it lists no temperature, restart the PC once so the driver can load.'
  }
} catch { Write-Host "Failed: $_" -ForegroundColor Red }
finally { Read-Host 'Press Enter to close' }
