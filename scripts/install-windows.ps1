[CmdletBinding()]
param(
  [string]$Code = "",
  [string]$Relay = "",
  [string]$Name = $env:COMPUTERNAME,
  [string]$BundleUrl = ""
)

$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$RelayUrl = $Relay.Trim().TrimEnd("/")
$FallbackBundleUrl = "https://github.com/anton911vh-a11y/agentdeck/releases/latest/download/agentdeck-host-windows.zip"
$FallbackVersionUrl = "https://github.com/anton911vh-a11y/agentdeck/releases/latest/download/version.json"

function Get-NodeMajorVersion {
  try {
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if (-not $cmd) { return 0 }
    $raw = (& node -v) 2>$null
    if (-not $raw) { return 0 }
    return [int]($raw.Trim().TrimStart("v").Split(".")[0])
  } catch {
    return 0
  }
}

Write-Host "Checking Node.js (>= 22)..."
$nodeMajor = Get-NodeMajorVersion
if ($nodeMajor -lt 22) {
  $winget = Get-Command winget -ErrorAction SilentlyContinue
  if ($winget) {
    Write-Host "Installing Node.js LTS via winget..."
    & winget install -e --id OpenJS.NodeJS.LTS --silent --accept-package-agreements --accept-source-agreements
    $nodeDir = Join-Path $env:ProgramFiles "nodejs"
    if (Test-Path $nodeDir) {
      $env:PATH = "$nodeDir;$env:PATH"
    }
    $nodeMajor = Get-NodeMajorVersion
  }
  if ($nodeMajor -lt 22) {
    throw "Node.js >= 22 is required. Install Node.js LTS from https://nodejs.org/ and re-run."
  }
}

$LocalHostPkg = if ($PSScriptRoot) { Join-Path $PSScriptRoot "..\apps\host-agent\package.json" } else { "" }
$ExtractedEntry = if ($PSScriptRoot) { Join-Path $PSScriptRoot "bin\agentdeck-host.mjs" } else { "" }
$ExtractedDist = if ($PSScriptRoot) { Join-Path $PSScriptRoot "dist\host-agent.mjs" } else { "" }

if ($LocalHostPkg -and (Test-Path $LocalHostPkg)) {
  $RepoRoot = Resolve-Path (Join-Path $PSScriptRoot "..")
  Set-Location $RepoRoot
  if (-not (Test-Path (Join-Path $RepoRoot "node_modules"))) {
    Write-Host "Installing npm dependencies..."
    & npm install
    if ($LASTEXITCODE -ne 0) { throw "npm install failed" }
  }
  Write-Host "Building AgentDeck host-agent..."
  & npm run build -w @agentdeck/host-agent
  if ($LASTEXITCODE -ne 0) { throw "host-agent build failed" }
  $EntryPoint = Join-Path $RepoRoot "apps\host-agent\bin\agentdeck-host.mjs"
} else {
  $InstallDir = Join-Path $env:LOCALAPPDATA "AgentDeck\host"
  New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null

  # Stop running scheduled task if upgrading in place
  & schtasks.exe /End /TN "AgentDeckHost" 2>$null | Out-Null
  Start-Sleep -Milliseconds 500

  if ($ExtractedEntry -and (Test-Path $ExtractedEntry) -and (Test-Path $ExtractedDist)) {
    $SourceDir = (Resolve-Path $PSScriptRoot).Path
    $TargetDir = (Resolve-Path $InstallDir).Path
    if ($SourceDir -ne $TargetDir) {
      Write-Host "Copying standalone AgentDeck Host to $InstallDir..."
      Copy-Item -Path (Join-Path $SourceDir "*") -Destination $InstallDir -Recurse -Force
    }
  } else {
    $ZipPath = Join-Path $env:TEMP "agentdeck-host-windows.zip"
    $PrimaryUrl = if ($BundleUrl) { $BundleUrl } elseif ($RelayUrl) { "$RelayUrl/download/agentdeck-host-windows.zip" } else { $FallbackBundleUrl }
    $VersionUrl = if ($BundleUrl) { "" } elseif ($RelayUrl) { "$RelayUrl/download/version.json" } else { $FallbackVersionUrl }
    Write-Host "Downloading AgentDeck Host from $PrimaryUrl..."
    try {
      Invoke-WebRequest -UseBasicParsing -Uri $PrimaryUrl -OutFile $ZipPath -TimeoutSec 60
    } catch {
      Write-Host "Primary download failed, trying GitHub Releases..."
      Invoke-WebRequest -UseBasicParsing -Uri $FallbackBundleUrl -OutFile $ZipPath -TimeoutSec 60
      $VersionUrl = $FallbackVersionUrl
    }
    if ($VersionUrl) {
      try {
        $Manifest = Invoke-RestMethod -UseBasicParsing -Uri $VersionUrl -TimeoutSec 20
        $ExpectedSha = [string]$Manifest.windowsBundleSha256
        if ($ExpectedSha -and $ExpectedSha -match '^[0-9a-fA-F]{64}$') {
          Write-Host "Verifying host bundle SHA-256..."
          $ActualSha = (Get-FileHash -Algorithm SHA256 -Path $ZipPath).Hash.ToLowerInvariant()
          if ($ActualSha -ne $ExpectedSha.ToLowerInvariant()) {
            Remove-Item -Path $ZipPath -Force -ErrorAction SilentlyContinue
            throw "SHA-256 mismatch for host bundle (expected $ExpectedSha, got $ActualSha)"
          }
        }
      } catch {
        if ($_.Exception.Message -like "*SHA-256 mismatch*") { throw }
      }
    }
    Write-Host "Extracting AgentDeck Host to $InstallDir..."
    Expand-Archive -Path $ZipPath -DestinationPath $InstallDir -Force
    Remove-Item -Path $ZipPath -Force -ErrorAction SilentlyContinue
  }

  Set-Location $InstallDir
  $EntryPoint = Join-Path $InstallDir "bin\agentdeck-host.mjs"
  if (-not (Test-Path $EntryPoint)) {
    throw "Installer package is incomplete: missing $EntryPoint"
  }
}

$AgentHome = if ($env:AGENTDECK_HOME) { $env:AGENTDECK_HOME } else { Join-Path $env:USERPROFILE ".agentdeck" }
$ConfigFile = Join-Path $AgentHome "config.json"

if ($Code) {
  if (-not $RelayUrl) {
    throw "Relay URL is required when pairing. Run with -Code <CODE> -Relay https://your-relay.example:8444"
  }
  Write-Host "Pairing Windows host '$Name' with $RelayUrl..."
  & node $EntryPoint pair $Code --relay $RelayUrl --name $Name
  if ($LASTEXITCODE -ne 0) { throw "Pairing failed" }
} elseif (-not (Test-Path $ConfigFile)) {
  throw "Pairing code and Relay URL are required for initial setup. Run with -Code <CODE> -Relay https://your-relay.example:8444"
} else {
  Write-Host "Existing pairing found at $ConfigFile; upgrading daemon..."
}

Write-Host "Installing Windows background task (Task Scheduler)..."
& node $EntryPoint install-service --start
if ($LASTEXITCODE -ne 0) { throw "Service installation failed" }

Write-Host ""
Write-Host "AgentDeck Host is installed and running in the background!"
Write-Host "Status check: node `"$EntryPoint`" status"
