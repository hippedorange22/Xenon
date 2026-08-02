$ErrorActionPreference = 'Stop'

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Definition
$csFile = Join-Path $scriptDir "XenonScreensaver.cs"
$scrFile = Join-Path $scriptDir "XenonScreensaver.scr"

$csc = "C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if (-not (Test-Path $csc)) {
    Write-Error "C# compiler not found at $csc"
}

Write-Host "Compiling XenonScreensaver.scr..."
& $csc /nologo /target:winexe /out:$scrFile /reference:System.Windows.Forms.dll,System.Drawing.dll $csFile
if ($LASTEXITCODE -ne 0) {
    Write-Error "Compilation failed."
}

Write-Host "Registering Screensaver..."
reg add "HKEY_CURRENT_USER\Control Panel\Desktop" /v SCRNSAVE.EXE /t REG_SZ /d $scrFile /f | Out-Null
reg add "HKEY_CURRENT_USER\Control Panel\Desktop" /v ScreenSaveActive /t REG_SZ /d "1" /f | Out-Null

Write-Host "Installation complete."
