# Installs or updates what prepare.ps1 made. Asks for admin once. Windows runs a program
# that may draw above the lock screen only from Program Files and with a trusted signature.
# -Check only verifies the files and lists what would change.
param([string]$Thumbprint, [string]$Sha256, [string]$Log, [switch]$Check)
$ErrorActionPreference = 'Stop'
$out = Join-Path (Split-Path $PSScriptRoot -Parent) 'out'
$dir = Join-Path $env:ProgramFiles 'Xenon Idle Mode'
$exe = Join-Path $dir 'xenon-idle.exe'
# The test app that came before this, and this one's own certificates.
$testDir = Join-Path $env:ProgramFiles 'XenonLockedGate'
$subjects = 'CN=Xenon Idle Mode', 'CN=Xenon Locked Gate Test'
function Get-Certs($store) { @(Get-ChildItem "Cert:\$store" | Where-Object { $subjects -contains $_.Subject -and $_.Issuer -eq $_.Subject }) }
function Stop-App($path) { Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq $path } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue } }

$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $Thumbprint) {
    # First part, without admin.
    $j = Get-Content (Join-Path $out 'xenon-idle.json') -Raw | ConvertFrom-Json
    $src = Join-Path $out 'xenon-idle.exe'
    if ((Get-FileHash $src).Hash -ne $j.sha256) { throw 'the exe is not the one that was prepared' }
    if ((Get-AuthenticodeSignature $src).SignerCertificate.Thumbprint -ne $j.thumbprint) { throw 'the exe is not signed as prepared' }
    if ($Check) {
        "Prepared files are consistent."
        "Would install: $exe"
        "Would trust:   $($j.thumbprint)"
        foreach ($d in $testDir, $dir) { if (Test-Path $d) { "Would replace: $d" } }
        foreach ($s in 'LocalMachine\Root', 'CurrentUser\CA') { foreach ($c in Get-Certs $s) { "Would remove:  $($c.Subject) $($c.Thumbprint) from $s" } }
        return
    }
    foreach ($c in Get-Certs 'CurrentUser\CA') { Remove-Item "Cert:\CurrentUser\CA\$($c.Thumbprint)" -Force }
    $result = Join-Path $out 'install.log'
    Remove-Item $result -ErrorAction SilentlyContinue
    if ($admin) { & $PSCommandPath -Thumbprint $j.thumbprint -Sha256 $j.sha256 -Log $result }
    else { Start-Process powershell.exe -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"", '-Thumbprint', $j.thumbprint, '-Sha256', $j.sha256, '-Log', "`"$result`"" }
    if (Test-Path $result) { Get-Content $result } else { 'The admin part did not run.' }
    return
}

# Second part, as administrator.
$lines = @()
try {
    $cert = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2 (Join-Path $out 'xenon-idle.cer')
    if ($cert.Thumbprint -ne $Thumbprint -or $cert.Subject -ne $subjects[0]) { throw 'the certificate does not match' }
    # Checked in a folder only an administrator can write to, so the file cannot be swapped.
    New-Item -ItemType Directory -Force $dir | Out-Null
    $new = Join-Path $dir 'new.exe'
    Copy-Item (Join-Path $out 'xenon-idle.exe') $new -Force
    if ((Get-FileHash $new).Hash -ne $Sha256) { Remove-Item $new -Force; throw 'the exe does not match' }

    Stop-App (Join-Path $testDir 'xenon-locked-gate.exe')
    Stop-App $exe
    Start-Sleep -Milliseconds 600
    if (Test-Path $testDir) { Remove-Item $testDir -Recurse -Force; $lines += 'Removed the lock test app.' }
    Move-Item $new $exe -Force
    $store = New-Object System.Security.Cryptography.X509Certificates.X509Store 'Root', 'LocalMachine'
    $store.Open('ReadWrite')
    try {
        $store.Add($cert)
        foreach ($c in Get-Certs 'LocalMachine\Root') { if ($c.Thumbprint -ne $Thumbprint) { $store.Remove($c); $lines += "Removed the certificate of $($c.Subject)." } }
    } finally { $store.Close() }
    $sig = Get-AuthenticodeSignature $exe
    if ($sig.Status -ne 'Valid') { & (Join-Path $PSScriptRoot 'uninstall.ps1') -Elevated; throw "the signature is $($sig.Status), so it was removed again" }
    $lines += "Installed $exe"
} catch { $lines += "FAILED: $_" }
$lines | Set-Content $Log
