# xenon-bootstrap.ps1 - shown by the NSIS post-install hook (hooks.nsh) when the app was
# installed on a PC with no Xenon server (no "Xenon Edge Widget" scheduled task).
#
# This personal build never downloads the server. It only explains how to set it up
# from the project folder.

Write-Host ''
Write-Host '  Xenon Personal Build' -ForegroundColor Cyan
Write-Host '  The app you just installed is only the screen. It also needs the' -ForegroundColor Gray
Write-Host '  Xenon server, which is not set up on this PC yet.' -ForegroundColor Gray
Write-Host ''
Write-Host '  To set it up, run INSTALL.bat from your own Xenon project folder.' -ForegroundColor White
Write-Host '  Nothing was downloaded.' -ForegroundColor Gray
Write-Host ''
Read-Host 'Press Enter to close this window'
exit 0
