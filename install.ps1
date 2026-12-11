$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {}

$Repo = 'pmndre/ping'
$NodeVersion = if ($env:PING_NODE_VERSION) { $env:PING_NODE_VERSION } else { 'v22.24.0' }
$NodeDistUrl = if ($env:PING_NODE_DIST_URL) { $env:PING_NODE_DIST_URL.TrimEnd('/') } else { 'https://nodejs.org/dist' }
$PingHome = if ($env:PING_HOME) { $env:PING_HOME } else { Join-Path $env:LOCALAPPDATA 'ping' }
$BinDir = if ($env:PING_BIN_DIR) { $env:PING_BIN_DIR } else { Join-Path $PingHome 'bin' }

function Get-Arch {
  try {
    $osArch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString().ToLowerInvariant()
    if ($osArch -eq 'arm64') { return 'arm64' }
    if ($osArch -eq 'x64') { return 'x64' }
  } catch {}

  $raw = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
  switch ($raw.ToUpperInvariant()) {
    'ARM64' { return 'arm64' }
    'AMD64' { return 'x64' }
    default { throw "Unsupported Windows architecture: $raw" }
  }
}

function Invoke-Download {
  param([string]$Url, [string]$OutFile)
  $params = @{ Uri = $Url; OutFile = $OutFile }
  if ($PSVersionTable.PSVersion.Major -lt 6) {
    $params['UseBasicParsing'] = $true
  }
  Invoke-WebRequest @params
}

function Get-ExpectedSha256 {
  param([string]$SumsFile, [string]$TargetName)
  foreach ($rawLine in Get-Content -Path $SumsFile) {
    $line = $rawLine.Trim()
    if (-not $line -or $line.StartsWith('#')) { continue }
    if ($line -match '^([0-9a-fA-F]{64})\s+\*?(.+)$') {
      $digest = $Matches[1].ToLowerInvariant()
      $name = $Matches[2].Trim()
      $base = [System.IO.Path]::GetFileName($name)
      if ($name -eq $TargetName -or $base -eq $TargetName) {
        return $digest
      }
    }
  }
  return $null
}

function Assert-Sha256 {
  param([string]$FilePath, [string]$Expected, [string]$Label)
  if (-not $Expected) {
    throw "Checksum for $Label not found."
  }
  $actual = (Get-FileHash -Path $FilePath -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actual -ne $Expected) {
    throw "SHA-256 mismatch for $Label (expected $Expected, got $actual)."
  }
}

$Arch = Get-Arch
$TarCmd = Get-Command tar.exe -ErrorAction SilentlyContinue
if (-not $TarCmd) {
  throw 'tar.exe is required (included in Windows 10 1803+ and Windows 11).'
}

$TmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("ping-install-" + [System.Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $TmpDir -Force | Out-Null

try {
  # 1. Install private official Node runtime (cached across upgrades)
  $NodeDir = Join-Path $PingHome 'runtime\node'
  $NodeBin = Join-Path $NodeDir 'node.exe'
  $NodeVersionFile = Join-Path $NodeDir '.version'

  if ((Test-Path $NodeBin) -and (Test-Path $NodeVersionFile) -and ((Get-Content -Path $NodeVersionFile -Raw).Trim() -eq $NodeVersion)) {
    Write-Host "Using bundled Node $NodeVersion"
  } else {
    $NodeBase = "node-$NodeVersion-win-$Arch"
    $NodeArchive = "$NodeBase.zip"
    $NodeSumsFile = Join-Path $TmpDir 'node-SHASUMS256.txt'
    $NodeZipFile = Join-Path $TmpDir $NodeArchive

    Write-Host "Downloading Node $NodeVersion (win-$Arch)..."
    Invoke-Download -Url "$NodeDistUrl/$NodeVersion/SHASUMS256.txt" -OutFile $NodeSumsFile
    $expectedNodeSha = Get-ExpectedSha256 -SumsFile $NodeSumsFile -TargetName $NodeArchive
    Invoke-Download -Url "$NodeDistUrl/$NodeVersion/$NodeArchive" -OutFile $NodeZipFile
    Assert-Sha256 -FilePath $NodeZipFile -Expected $expectedNodeSha -Label $NodeArchive

    $NodeExtractDir = Join-Path $TmpDir 'node-extract'
    New-Item -ItemType Directory -Path $NodeExtractDir -Force | Out-Null
    & $TarCmd.Source -xf $NodeZipFile -C $NodeExtractDir "$NodeBase/node.exe" 2>$null
    $ExtractedNode = Join-Path $NodeExtractDir "$NodeBase\node.exe"
    if (-not (Test-Path $ExtractedNode)) {
      Expand-Archive -LiteralPath $NodeZipFile -DestinationPath $NodeExtractDir -Force
    }
    if (-not (Test-Path $ExtractedNode)) {
      throw "Downloaded Node archive did not contain $NodeBase\node.exe."
    }

    New-Item -ItemType Directory -Path $NodeDir -Force | Out-Null
    $TmpNodeBin = "$NodeBin.tmp.$PID"
    Copy-Item -LiteralPath $ExtractedNode -Destination $TmpNodeBin -Force
    Move-Item -LiteralPath $TmpNodeBin -Destination $NodeBin -Force
    Set-Content -Path $NodeVersionFile -Value $NodeVersion -NoNewline
  }

  # 2. Download and verify ping release bundle
  if ($env:PING_RELEASE_URL) {
    $ReleaseBase = $env:PING_RELEASE_URL.TrimEnd('/')
  } elseif ($env:PING_VERSION) {
    $Tag = if ($env:PING_VERSION.StartsWith('v')) { $env:PING_VERSION } else { "v$($env:PING_VERSION)" }
    $ReleaseBase = "https://github.com/$Repo/releases/download/$Tag"
  } else {
    $ReleaseBase = "https://github.com/$Repo/releases/latest/download"
  }

  $ArchiveName = 'ping-dist.tar.gz'
  $SumsFile = Join-Path $TmpDir 'SHA256SUMS'
  $ArchiveFile = Join-Path $TmpDir $ArchiveName

  Write-Host 'Downloading ping...'
  Invoke-Download -Url "$ReleaseBase/SHA256SUMS" -OutFile $SumsFile
  $expectedAppSha = Get-ExpectedSha256 -SumsFile $SumsFile -TargetName $ArchiveName
  Invoke-Download -Url "$ReleaseBase/$ArchiveName" -OutFile $ArchiveFile
  Assert-Sha256 -FilePath $ArchiveFile -Expected $expectedAppSha -Label $ArchiveName

  New-Item -ItemType Directory -Path $PingHome -Force | Out-Null
  $StageDir = Join-Path $PingHome ".app.new.$PID"
  $BackupDir = Join-Path $PingHome ".app.old.$PID"
  $AppDir = Join-Path $PingHome 'app'

  if (Test-Path $StageDir) { Remove-Item -LiteralPath $StageDir -Recurse -Force }
  if (Test-Path $BackupDir) { Remove-Item -LiteralPath $BackupDir -Recurse -Force }
  New-Item -ItemType Directory -Path $StageDir -Force | Out-Null

  & $TarCmd.Source -xzf $ArchiveFile -C $StageDir
  if ($LASTEXITCODE -ne 0) {
    throw "Failed to extract $ArchiveName."
  }

  $StagedCli = Join-Path $StageDir 'dist\cli.js'
  if (-not (Test-Path $StagedCli)) {
    throw 'Downloaded ping bundle is missing dist\cli.js.'
  }

  $HadApp = Test-Path $AppDir
  try {
    if ($HadApp) {
      Move-Item -LiteralPath $AppDir -Destination $BackupDir -Force
    }
    Move-Item -LiteralPath $StageDir -Destination $AppDir -Force
  } catch {
    if ($HadApp -and (Test-Path $BackupDir) -and -not (Test-Path $AppDir)) {
      try { Move-Item -LiteralPath $BackupDir -Destination $AppDir -Force } catch {}
    }
    throw
  }
  if (Test-Path $BackupDir) {
    Remove-Item -LiteralPath $BackupDir -Recurse -Force -ErrorAction SilentlyContinue
  }

  # 3. Write pingd.cmd shim
  New-Item -ItemType Directory -Path $BinDir -Force | Out-Null
  $ShimPath = Join-Path $BinDir 'pingd.cmd'
  $CliPath = Join-Path $AppDir 'dist\cli.js'
  $ShimContent = "@echo off`r`nsetlocal`r`n`"$NodeBin`" `"$CliPath`" %*`r`n"
  [System.IO.File]::WriteAllText($ShimPath, $ShimContent, [System.Text.Encoding]::ASCII)

  $InstalledVersion = (& $NodeBin $CliPath --version).Trim()
  if (-not $InstalledVersion) {
    throw 'Installed pingd failed verification.'
  }

  # 4. Ensure BinDir is on User PATH and current session PATH
  $PathModified = $false
  if ($env:PING_NO_MODIFY_PATH -ne '1') {
    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    $parts = @()
    if ($userPath) {
      $parts = $userPath -split ';' | Where-Object { $_.Trim() -ne '' }
    }
    $alreadyInUserPath = $false
    foreach ($p in $parts) {
      if ($p.TrimEnd('\').Equals($BinDir.TrimEnd('\'), [System.StringComparison]::OrdinalIgnoreCase)) {
        $alreadyInUserPath = $true
        break
      }
    }
    if (-not $alreadyInUserPath) {
      $newUserPath = (@($BinDir) + $parts) -join ';'
      [Environment]::SetEnvironmentVariable('Path', $newUserPath, 'User')
      $PathModified = $true
    }
  }

  $sessionParts = ($env:Path -split ';') | Where-Object { $_.Trim() -ne '' }
  $alreadyInSession = $false
  foreach ($p in $sessionParts) {
    if ($p.TrimEnd('\').Equals($BinDir.TrimEnd('\'), [System.StringComparison]::OrdinalIgnoreCase)) {
      $alreadyInSession = $true
      break
    }
  }
  if (-not $alreadyInSession) {
    $env:Path = "$BinDir;$env:Path"
  }

  Write-Host ''
  Write-Host "Installed ping v$InstalledVersion -> $ShimPath"
  if ($PathModified) {
    Write-Host "Added $BinDir to your user PATH (active in this terminal now)."
  }
  Write-Host ''
  Write-Host 'Next steps:'
  Write-Host '  pingd setup      # pick models to download'
  Write-Host '  pingd            # start the local scheduler'
} finally {
  if (Test-Path $TmpDir) {
    Remove-Item -LiteralPath $TmpDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}
