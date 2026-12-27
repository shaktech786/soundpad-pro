# Starts the packaged Prelive Deck, closes its window the way the X button does,
# and checks the app is still running and opens again. CI only: it opens a window.
$ErrorActionPreference = 'Stop'
if (-not $env:CI) { throw 'This opens a window, so it only runs in CI.' }

$exe = Join-Path $PSScriptRoot '../../dist/win-unpacked/Prelive Deck.exe' | Resolve-Path

function Wait-Until([scriptblock]$Test, [int]$Seconds, [string]$What) {
  $end = (Get-Date).AddSeconds($Seconds)
  while ((Get-Date) -lt $end) {
    if (& $Test) { Write-Host "ok - $What"; return }
    Start-Sleep -Milliseconds 500
  }
  throw "not ok - $What (waited $Seconds s)"
}

$deck = Start-Process -FilePath $exe -PassThru
try {
  $hasWindow = { $deck.Refresh(); -not $deck.HasExited -and $deck.MainWindowHandle -ne 0 }
  Wait-Until $hasWindow 60 'the packaged app opens a window'
  Start-Sleep -Seconds 3

  $deck.Refresh()
  if (-not $deck.CloseMainWindow()) { throw 'not ok - the window did not accept a close' }
  Wait-Until { $deck.Refresh(); $deck.HasExited -or $deck.MainWindowHandle -eq 0 } 15 'the window goes away'

  Start-Sleep -Seconds 5
  $deck.Refresh()
  if ($deck.HasExited) { throw "not ok - closing the window ended the app (exit code $($deck.ExitCode))" }
  Write-Host 'ok - the app is still running 5 s later'

  Start-Process -FilePath $exe | Out-Null
  Wait-Until $hasWindow 30 'starting Deck again brings the same window back'
} finally {
  Get-Process -Name 'Prelive Deck' -ErrorAction SilentlyContinue | Stop-Process -Force
}
