# Removes the lock-screen program, its certificate and anything left of the test app
# before it. Asks for admin once. Idle mode keeps working while the PC is unlocked.
param([switch]$Elevated)
$ErrorActionPreference = 'Stop'
$subjects = 'CN=Xenon Idle Mode', 'CN=Xenon Locked Gate Test'
if (-not $Elevated) {
    Get-ChildItem Cert:\CurrentUser\CA | Where-Object { $subjects -contains $_.Subject -and $_.Issuer -eq $_.Subject } | ForEach-Object { Remove-Item "Cert:\CurrentUser\CA\$($_.Thumbprint)" -Force }
    Start-Process powershell.exe -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"", '-Elevated'
    if (Test-Path (Join-Path $env:ProgramFiles 'Xenon Idle Mode')) { 'It is still installed.' } else { 'Removed.' }
    return
}
foreach ($d in 'Xenon Idle Mode', 'XenonLockedGate') {
    $dir = Join-Path $env:ProgramFiles $d
    Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -like "$dir\*" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Start-Sleep -Milliseconds 400
    if (Test-Path $dir) { Remove-Item $dir -Recurse -Force }
}
Get-ChildItem Cert:\LocalMachine\Root | Where-Object { $subjects -contains $_.Subject -and $_.Issuer -eq $_.Subject } | ForEach-Object { Remove-Item "Cert:\LocalMachine\Root\$($_.Thumbprint)" -Force }
