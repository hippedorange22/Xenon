# Data used per day, from the counters Windows keeps for Settings > Data usage (about
# 60 days back). -Days sets how far to look. Slow (seconds), so server.js runs it in a
# process of its own, rarely, and only while a network card is on screen.
param([int]$Days = 38)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false

Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Networking.Connectivity.NetworkInformation, Windows.Networking.Connectivity, ContentType = WindowsRuntime]
$null = [Windows.Networking.Connectivity.NetworkUsage, Windows.Networking.Connectivity, ContentType = WindowsRuntime]
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0].MakeGenericMethod([System.Collections.Generic.IReadOnlyList[Windows.Networking.Connectivity.NetworkUsage]])

# A VPN's traffic also passes through the real adapter, so counting both doubles it.
$virtual = @{}
foreach ($nic in [System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()) {
  if ($nic.Description -match 'virtual|hyper-v|vmware|virtualbox|\btap\b|tap-|tun(nel)?\b|vpn|wireguard|wintun|loopback') {
    $virtual[([guid]$nic.Id)] = $true
  }
}

$today = (Get-Date).Date
$from = $today.AddDays(1 - $Days)
$rx = New-Object 'long[]' $Days
$tx = New-Object 'long[]' $Days
$states = New-Object Windows.Networking.Connectivity.NetworkUsageStates
$jobs = @()
foreach ($p in [Windows.Networking.Connectivity.NetworkInformation]::GetConnectionProfiles()) {
  if ($p.NetworkAdapter -and $virtual[$p.NetworkAdapter.NetworkAdapterId]) { continue }
  $jobs += $asTask.Invoke($null, @($p.GetNetworkUsageAsync([DateTimeOffset]$from, [DateTimeOffset]$today.AddDays(1), 'PerDay', $states)))
}
foreach ($job in $jobs) {
  # A profile Windows has no records for fails on its own; the others still count.
  try { $usage = $job.GetAwaiter().GetResult() } catch { continue }
  $i = 0
  foreach ($day in $usage) {
    if ($i -ge $Days) { break }
    $rx[$i] += [long]$day.BytesReceived
    $tx[$i] += [long]$day.BytesSent
    $i++
  }
}
$out = for ($i = 0; $i -lt $Days; $i++) {
  [pscustomobject]@{ date = $from.AddDays($i).ToString('yyyy-MM-dd'); rx = $rx[$i]; tx = $tx[$i] }
}
# server.js reads objects, not bare lists.
ConvertTo-Json @{ days = @($out) } -Compress
