# One-line installer for the Ensemble CLI standalone binary on Windows.
# Usage (PowerShell):
#   irm https://raw.githubusercontent.com/ensemble-agent/ensemble-cli/main/scripts/install.ps1 | iex
#
# Environment overrides:
#   $env:ENSEMBLE_VERSION       Release tag to install (default: latest, e.g. v0.1.0)
#   $env:ENSEMBLE_INSTALL_DIR   Installation directory (default: %LOCALAPPDATA%\ensemble\bin)
#   $env:ENSEMBLE_REPO          GitHub repository (default: ensemble-agent/ensemble-cli)
#   $env:ENSEMBLE_BASE_URL      Release base URL or mirror (default: https://github.com/$env:ENSEMBLE_REPO/releases)

$ErrorActionPreference = 'Stop'

$repo = if ($env:ENSEMBLE_REPO) { $env:ENSEMBLE_REPO } else { 'ensemble-agent/ensemble-cli' }
$baseUrl = if ($env:ENSEMBLE_BASE_URL) { $env:ENSEMBLE_BASE_URL.TrimEnd('/') } else { "https://github.com/$repo/releases" }
$version = if ($env:ENSEMBLE_VERSION) { $env:ENSEMBLE_VERSION.Trim() } else { '' }
if ($version -match '^[0-9]') { $version = "v$version" }

$archRaw = $env:PROCESSOR_ARCHITECTURE
if (-not $archRaw) {
  $archRaw = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString()
}
switch ($archRaw.ToUpperInvariant()) {
  'AMD64' { $arch = 'x64' }
  'X64' { $arch = 'x64' }
  'ARM64' { $arch = 'arm64' }
  default { throw "Unsupported architecture: $archRaw. Supported architectures: x64, arm64." }
}

$asset = "ensemble-windows-$arch.zip"
$binaryInArchive = "ensemble-windows-$arch.exe"
if ($version) {
  $releaseBase = "$baseUrl/download/$version"
} else {
  $releaseBase = "$baseUrl/latest/download"
}
$assetUrl = "$releaseBase/$asset"
$sumsUrl = "$releaseBase/SHA256SUMS"

$tmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("ensemble-install-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmpDir -Force | Out-Null

function Invoke-Download {
  param([string]$Uri, [string]$OutFile)
  $params = @{ Uri = $Uri; OutFile = $OutFile }
  if ($PSVersionTable.PSVersion.Major -lt 6) { $params.UseBasicParsing = $true }
  Invoke-WebRequest @params
}

try {
  try {
    if ([Net.ServicePointManager]::SecurityProtocol -notmatch 'Tls12') {
      [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    }
  } catch {
    # .NET Core / PowerShell 7 uses system TLS defaults.
  }

  Write-Host "Downloading Ensemble CLI (windows/$arch)..."
  $zipPath = Join-Path $tmpDir $asset
  $sumsPath = Join-Path $tmpDir 'SHA256SUMS'
  Invoke-Download -Uri $assetUrl -OutFile $zipPath
  Invoke-Download -Uri $sumsUrl -OutFile $sumsPath

  $expected = $null
  foreach ($line in Get-Content -Path $sumsPath) {
    if ($line -match '^\s*([0-9a-fA-F]{64})\s+\*?(.+?)\s*$') {
      if ($Matches[2] -eq $asset) {
        $expected = $Matches[1].ToLowerInvariant()
        break
      }
    }
  }
  if (-not $expected) { throw "No checksum found for $asset in SHA256SUMS." }
  $actual = (Get-FileHash -Path $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actual -ne $expected) { throw "Checksum verification failed for $asset." }

  Expand-Archive -Path $zipPath -DestinationPath $tmpDir -Force
  $sourceBinary = Join-Path $tmpDir $binaryInArchive
  if (-not (Test-Path $sourceBinary)) { throw "Archive did not contain $binaryInArchive." }

  $installDir = $env:ENSEMBLE_INSTALL_DIR
  if (-not $installDir) {
    if ($env:LOCALAPPDATA) {
      $installDir = Join-Path $env:LOCALAPPDATA 'ensemble\bin'
    } else {
      $installDir = Join-Path $HOME '.local\bin'
    }
  }
  if ($installDir.StartsWith('~/')) { $installDir = Join-Path $HOME $installDir.Substring(2) }

  New-Item -ItemType Directory -Path $installDir -Force | Out-Null
  $dest = Join-Path $installDir 'ensemble.exe'
  Copy-Item -Path $sourceBinary -Destination $dest -Force

  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  $parts = @()
  if ($userPath) { $parts = @($userPath.Split(';') | Where-Object { $_ -ne '' }) }
  $normalizedInstall = $installDir.TrimEnd('\').ToLowerInvariant()
  $hasDir = $false
  foreach ($part in $parts) {
    if ($part.TrimEnd('\').ToLowerInvariant() -eq $normalizedInstall) { $hasDir = $true; break }
  }
  if (-not $hasDir) {
    try {
      $newPath = if ($parts.Count -gt 0) { (($parts + $installDir) -join ';') } else { $installDir }
      [Environment]::SetEnvironmentVariable('Path', $newPath, 'User')
      $env:Path = "$installDir;$env:Path"
      Write-Host "Added $installDir to your user PATH."
    } catch {
      Write-Warning "Could not update your user PATH automatically. Add $installDir manually."
    }
  }

  try { & $dest --version } catch {}
  Write-Host "Installed Ensemble CLI to $dest"
  Write-Host 'Run: ensemble --help'
} finally {
  Remove-Item -Path $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
}
