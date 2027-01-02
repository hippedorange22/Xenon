# No admin. Builds the lock-screen variant and signs it with a certificate that is used
# once: its private key is deleted straight away, so nothing else can ever be signed with it.
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$out = Join-Path $root 'out'
$env:XENON_UIACCESS = '1'
Push-Location $root
try { cargo build --release --offline --target-dir (Join-Path $root 'target\lock-screen'); if ($LASTEXITCODE) { throw 'cargo build failed' } } finally { Pop-Location; $env:XENON_UIACCESS = $null }
New-Item -ItemType Directory -Force $out | Out-Null
$exe = Join-Path $out 'xenon-idle.exe'
Copy-Item (Join-Path $root 'target\lock-screen\release\xenon-blackout.exe') $exe -Force
$cert = New-SelfSignedCertificate -Type CodeSigningCert -Subject 'CN=Xenon Idle Mode' -CertStoreLocation Cert:\CurrentUser\My -KeyUsage DigitalSignature -KeyExportPolicy NonExportable -NotAfter (Get-Date).AddYears(10)
try {
    Set-AuthenticodeSignature -FilePath $exe -Certificate $cert -HashAlgorithm SHA256 | Out-Null
    Export-Certificate -Cert $cert -FilePath (Join-Path $out 'xenon-idle.cer') -Force | Out-Null
} finally {
    Remove-Item "Cert:\CurrentUser\My\$($cert.Thumbprint)" -DeleteKey -Force
    # Windows also leaves a public copy here.
    Remove-Item "Cert:\CurrentUser\CA\$($cert.Thumbprint)" -Force -ErrorAction SilentlyContinue
}
if ((Get-AuthenticodeSignature $exe).SignerCertificate.Thumbprint -ne $cert.Thumbprint) { throw 'the exe is not signed by the new certificate' }
@{ thumbprint = $cert.Thumbprint; sha256 = (Get-FileHash $exe).Hash } | ConvertTo-Json | Set-Content (Join-Path $out 'xenon-idle.json')
'Ready: run install.ps1 next. It asks for admin once.'
