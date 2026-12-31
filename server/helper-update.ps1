# Xenon Helper check - the single source of truth for the helper's minimum version.
# Run by install.ps1 as a CHILD process (never dot-sourced).
#
# This personal build never downloads the helper. When server\helper\xenon-helper.exe
# is missing or too old it only says how to build one locally.
#
# Exit codes: 0 = the helper is at/above the required version, or nothing to do.
# 1 = a newer helper has to be built first.

[CmdletBinding()]
param(
  [switch]$InstallIfMissing,   # also install when no exe exists yet (installer path)
  [string]$HelperDir           # defaults to <this script's dir>\helper
)

$ErrorActionPreference = 'Stop'

# THE required helper version. Bump this whenever a helper stdio protocol or behaviour
# changes together with helper/XenonHelper.csproj <Version>.
$minVersion = [Version]'0.6.1'

if (-not $HelperDir) { $HelperDir = Join-Path $PSScriptRoot 'helper' }
$exe = Join-Path $HelperDir 'xenon-helper.exe'

function Write-HU($m) { Write-Host "[helper-update] $m" }
function Get-FileVer($path) { try { [Version](Get-Item $path).VersionInfo.FileVersion } catch { $null } }

$have = $null
if (Test-Path $exe) {
  $have = Get-FileVer $exe
  if ($have -and $have -ge $minVersion) { Write-HU "up to date (v$have)"; exit 0 }
} elseif (-not $InstallIfMissing) {
  Write-HU 'no helper present; nothing to refresh'
  exit 0
}

Write-HU "v$minVersion or newer is needed. Build it with: dotnet publish helper -c Release -o server/helper"
exit 1
