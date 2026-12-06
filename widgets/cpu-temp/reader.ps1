# Runs as SYSTEM from C:\Program Files\Claudbot Sensors (setup.ps1 puts it there).
# Writes the CPU temperature to cpu-temp.txt every 3 seconds. Nothing else: no
# network, no window, no input. -Once prints what it found and exits.
param([switch]$Once)
$ErrorActionPreference = 'Stop'
Get-ChildItem $PSScriptRoot -Filter *.dll | ForEach-Object { try { [void][Reflection.Assembly]::LoadFrom($_.FullName) } catch { } }
$pc = New-Object LibreHardwareMonitor.Hardware.Computer
$pc.IsCpuEnabled = $true
$pc.Open()
$out = Join-Path $PSScriptRoot 'cpu-temp.txt'
try {
  do {
    $best = $null
    foreach ($hw in $pc.Hardware) {
      $hw.Update()
      $temps = @($hw.Sensors | Where-Object { "$($_.SensorType)" -eq 'Temperature' -and $_.Value -gt 0 })
      if ($Once) { "$($hw.Name): $(($temps | ForEach-Object { "$($_.Name) $($_.Value)" }) -join ', ')" }
      # AMD calls the whole-chip reading Tctl/Tdie, Intel calls it CPU Package.
      $pick = @($temps | Where-Object { $_.Name -match 'Tctl|Tdie|Package' }) + $temps | Select-Object -First 1
      if ($pick) { $best = $pick.Value }
    }
    if ($best -and -not $Once) { [IO.File]::WriteAllText($out, ([double]$best).ToString('0.0', [Globalization.CultureInfo]::InvariantCulture)) }
    if (-not $Once) { Start-Sleep 3 }
  } while (-not $Once)
} finally { $pc.Close() }
