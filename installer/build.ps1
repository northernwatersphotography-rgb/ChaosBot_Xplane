$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $repoRoot

npm.cmd run build:exe
if ($LASTEXITCODE -ne 0) {
  throw 'The bot executable build failed.'
}

$iscc = Get-Command ISCC.exe -ErrorAction SilentlyContinue
if (-not $iscc) {
  $candidates = @(
	(Join-Path $env:LOCALAPPDATA 'Programs\Inno\ISCC.exe'),
	(Join-Path $env:ProgramFiles 'Inno Setup 7\ISCC.exe'),
	(Join-Path $env:ProgramFiles 'Inno Setup 6\ISCC.exe'),
	(Join-Path ${env:ProgramFiles(x86)} 'Inno Setup 7\ISCC.exe'),
	(Join-Path ${env:ProgramFiles(x86)} 'Inno Setup 6\ISCC.exe')
  )
  $isccPath = $candidates | Where-Object { Test-Path $_ } | Select-Object -First 1
} else {
  $isccPath = $iscc.Source
}

if (-not $isccPath) {
  throw 'Inno Setup 6 or 7 is required to create the installer. Install it, then run this script again.'
}

& $isccPath (Join-Path $PSScriptRoot 'setup.iss')
if ($LASTEXITCODE -ne 0) {
  throw 'The installer compilation failed.'
}
Write-Host "Installer created in $repoRoot\dist\installer"
