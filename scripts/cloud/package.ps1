param(
  [switch]$IncludePrivateState,
  [switch]$Force
)

$ErrorActionPreference = 'Stop'
$projectRoot = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$artifactRoot = Join-Path $projectRoot 'artifacts'
New-Item -ItemType Directory -Path $artifactRoot -Force | Out-Null
$sourceZip = Join-Path $artifactRoot 'Yuxivo-cloud.zip'
$stateZip = Join-Path $artifactRoot 'Yuxivo-private-state.zip'
$targets = @($sourceZip)
if ($IncludePrivateState) { $targets += $stateZip }
foreach ($target in $targets) {
  if ((Test-Path -LiteralPath $target) -and -not $Force) {
    throw "Tệp đã tồn tại. Dùng -Force nếu muốn thay thế $target"
  }
}

Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

function Add-CloudArchiveFile {
  param($Archive, [string]$Source, [string]$Entry, [bool]$StoreOnly = $false)
  $level = [System.IO.Compression.CompressionLevel]::Fastest
  if ($StoreOnly) { $level = [System.IO.Compression.CompressionLevel]::NoCompression }
  [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($Archive, $Source, $Entry, $level) | Out-Null
}

function Write-CloudArchive {
  param([string]$Target, [scriptblock]$Populate)
  $temporaryZip = Join-Path $artifactRoot ([guid]::NewGuid().ToString() + '.zip.tmp')
  try {
    $stream = [System.IO.File]::Open($temporaryZip, [System.IO.FileMode]::CreateNew)
    try {
      $archive = [System.IO.Compression.ZipArchive]::new($stream, [System.IO.Compression.ZipArchiveMode]::Create, $false)
      try { & $Populate $archive } finally { $archive.Dispose() }
    } finally { $stream.Dispose() }
    Move-Item -LiteralPath $temporaryZip -Destination $Target -Force:$Force
  } finally {
    if (Test-Path -LiteralPath $temporaryZip) { Remove-Item -LiteralPath $temporaryZip -Force }
  }
}

Write-CloudArchive $sourceZip {
  param($archive)
  $rootFiles = @(
    'package.json', 'pnpm-lock.yaml', 'tsconfig.json', 'vitest.config.ts',
    'Dockerfile.cloud', 'Dockerfile.cloud.dockerignore', 'compose.cloud.yml',
    '.env.cloud.example', '.gitignore', '.dockerignore', 'Dockerfile.worker', 'docker-compose.n8n.yml',
    '.agents/skills/yuxivo-fanpage-growth/SKILL.md'
  )
  foreach ($relative in $rootFiles) {
    Add-CloudArchiveFile $archive (Join-Path $projectRoot $relative) $relative
  }
  foreach ($directory in @('src', 'assets', 'content', 'scripts', 'workflows', 'docs')) {
    $directoryPath = Join-Path $projectRoot $directory
    foreach ($file in Get-ChildItem -LiteralPath $directoryPath -Recurse -File -Force) {
      if ($file.Name -like '.env*' -or $file.Extension -in @('.log', '.part')) { continue }
      $relative = $file.FullName.Substring($projectRoot.Length + 1).Replace('\', '/')
      Add-CloudArchiveFile $archive $file.FullName $relative
    }
  }
}
Write-Output "Gói mã nguồn đã ghi vào $sourceZip"

if ($IncludePrivateState) {
  $temporaryDirectory = Join-Path $artifactRoot ('.state-' + [guid]::NewGuid().ToString())
  New-Item -ItemType Directory -Path $temporaryDirectory | Out-Null
  try {
    & node (Join-Path $PSScriptRoot 'prepare-state.mjs') $temporaryDirectory
    if ($LASTEXITCODE -ne 0) { throw 'Không chuẩn bị được dữ liệu chuyển máy chủ.' }
    $manifest = Get-Content -LiteralPath (Join-Path $temporaryDirectory 'manifest.json') -Raw | ConvertFrom-Json
    Write-CloudArchive $stateZip {
      param($archive)
      Add-CloudArchiveFile $archive (Join-Path $temporaryDirectory 'state.json') 'data/state.json'
      foreach ($item in $manifest) {
        Add-CloudArchiveFile $archive $item.source $item.entry $true
      }
    }
    Write-Output "Gói dữ liệu riêng đã ghi vào $stateZip"
  } finally {
    foreach ($name in @('state.json', 'manifest.json')) {
      $file = Join-Path $temporaryDirectory $name
      if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file -Force }
    }
    if (Test-Path -LiteralPath $temporaryDirectory) { Remove-Item -LiteralPath $temporaryDirectory }
  }
}
