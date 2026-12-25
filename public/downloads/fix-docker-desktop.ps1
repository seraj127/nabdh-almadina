<#
  fix-docker-desktop.ps1
  Repair helper for Docker Desktop on Windows (WSL2 backend) - Nabdh Almadina workbench.

  Usage (PowerShell):
    powershell -ExecutionPolicy Bypass -File .\fix-docker-desktop.ps1                # diagnostics ONLY (read-only, changes nothing)
    powershell -ExecutionPolicy Bypass -File .\fix-docker-desktop.ps1 -ApplyFixes    # diagnostics + guided repairs + verification
    Add -Yes to auto-confirm each repair prompt (unattended run)

  Safety guarantees:
    - Without -ApplyFixes the script changes NOTHING on the system.
    - It NEVER deletes Docker data ("Clean / Purge data" is never executed by it).
    - The only state changes it can make (each behind a prompt):
        1) wsl --shutdown            2) wsl --update
        3) starting Docker Desktop   4) starting com.docker.service
        5) enabling Windows optional features (requires admin, then a reboot)
#>
#Requires -Version 5.1
[CmdletBinding()]
param(
  [switch]$ApplyFixes,
  [switch]$Yes
)

$ErrorActionPreference = 'Continue'
$dockerDesktopExe = Join-Path $env:ProgramFiles 'Docker\Docker\Docker Desktop.exe'

function Section($t) { Write-Host ''; Write-Host "===== $t =====" -ForegroundColor Cyan }
function Info($m)    { Write-Host "  $m" -ForegroundColor Gray }
function Ok($m)      { Write-Host "  $m" -ForegroundColor Green }
function Warn($m)    { Write-Host "  $m" -ForegroundColor Yellow }
function Err($m)     { Write-Host "  $m" -ForegroundColor Red }
function Confirm($q) {
  if ($Yes) { return $true }
  $r = Read-Host "  $q [y/N]"
  return ($r -match '^[Yy]')
}
function Test-Engine {
  if (-not (Get-Command docker -ErrorAction SilentlyContinue)) { return $false }
  & docker version *> $null
  return ($LASTEXITCODE -eq 0)
}

# ---------------------------------------------------------------
Section 'PHASE 1: DIAGNOSTICS (read-only)'

if (Get-Command wsl -ErrorAction SilentlyContinue) {
  Info '--- wsl --status ---'
  wsl --status
  Info '--- wsl --version ---'
  wsl --version
  Info '--- wsl -l -v (is docker-desktop distro listed? Running or Stopped?) ---'
  wsl -l -v
} else {
  Err 'wsl.exe not found. WSL is not installed or not on PATH.'
}

Section 'PHASE 1.1: SERVICES / FIRMWARE / DISK / NETWORK / LOGS'

Info '--- Windows services ---'
Get-Service LxssManager, com.docker.service -ErrorAction SilentlyContinue |
  Format-Table Name, Status, StartType -AutoSize | Out-String | Write-Host

$vt = (Get-CimInstance Win32_Processor).VirtualizationFirmwareEnabled
if ($vt) { Ok "VirtualizationFirmwareEnabled = $vt (BIOS virtualization is ON)" }
else     { Err "VirtualizationFirmwareEnabled = $vt -> enable VT-x/AMD-V in BIOS/UEFI. This alone blocks the engine." }

$driveName = (Get-Item $env:LOCALAPPDATA).PSDrive.Name
$freeGB = [math]::Round((Get-PSDrive $driveName).Free / 1GB, 1)
Info "Free disk on drive $driveName (LOCALAPPDATA): $freeGB GB"
if ($freeGB -lt 10) { Warn 'Less than 10 GB free - the WSL engine may fail to start.' }

try {
  $adapters = @(Get-NetAdapter -ErrorAction SilentlyContinue | Where-Object { $_.Name -like '*WSL*' })
  if ($adapters.Count -gt 0) { $adapters | Format-Table Name, Status -AutoSize | Out-String | Write-Host }
  else { Warn 'No *WSL* network adapter visible (normal while the engine is down).' }
} catch { Warn "Get-NetAdapter failed: $($_.Exception.Message)" }

$logDir = Join-Path $env:LOCALAPPDATA 'Docker\log'
if (Test-Path $logDir) {
  Info '--- 5 newest Docker log files ---'
  Get-ChildItem $logDir -Recurse -File -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending | Select-Object -First 5 |
    Format-Table LastWriteTime, Length, FullName -AutoSize | Out-String | Write-Host
  $dockerd = Join-Path $logDir 'vm\dockerd.log'
  if (Test-Path $dockerd) {
    Info '--- last 20 lines of dockerd.log (vm) ---'
    Get-Content $dockerd -Tail 20
  }
} else { Warn "Docker log folder not found: $logDir" }

$engineUp = Test-Engine
if ($engineUp) { Ok 'docker engine responds already (docker version OK).' }
else { Warn 'docker engine NOT responding.' }

# ---------------------------------------------------------------
if (-not $ApplyFixes) {
  Section 'PHASE 2: SKIPPED (read-only run)'
  Info 'Re-run with -ApplyFixes to execute the guided repairs in safe order.'
  Info 'If any line above is RED, send the full output back for analysis.'
  exit 0
}

Section 'PHASE 2: REPAIRS (in safe order, each behind a prompt)'

if ($engineUp) {
  Ok 'Engine already up - skipping repairs.'
}

if (-not $engineUp) {
  if (Confirm 'Fix 1: wsl --shutdown, then restart Docker Desktop (fixes most stuck-WSL cases)?') {
    if (Get-Command wsl -ErrorAction SilentlyContinue) {
      wsl --shutdown
      Ok 'WSL shut down.'
    }
    if (Test-Path $dockerDesktopExe) {
      Start-Process $dockerDesktopExe
      Ok 'Docker Desktop launching - waiting up to 180s for the engine...'
      $deadline = (Get-Date).AddSeconds(180)
      while (((Get-Date) -lt $deadline) -and -not (Test-Engine)) { Start-Sleep -Seconds 10 }
      if (Test-Engine) { Ok 'Engine is UP after Fix 1.'; $engineUp = $true }
      else { Warn 'Engine still down after Fix 1 - continuing to Fix 2.' }
    } else { Err "Docker Desktop exe not found: $dockerDesktopExe" }
  }
}

if (-not $engineUp) {
  if (Confirm 'Fix 2: wsl --update (refresh the WSL kernel; may require a reboot afterwards)?') {
    wsl --update
    Warn 'If the kernel changed: REBOOT Windows, reopen Docker Desktop, then re-run this script.'
  }
}

if (-not $engineUp) {
  if (Confirm 'Fix 3: start com.docker.service (needs an elevated PowerShell)?') {
    try {
      Start-Service com.docker.service -ErrorAction Stop
      Ok 'Service started.'
    } catch { Err "Could not start the service (re-run this script as Administrator): $($_.Exception.Message)" }
  }
}

if (-not $engineUp) {
  if (Confirm 'Fix 4: enable Windows optional features VirtualMachinePlatform + Microsoft-Windows-Subsystem-Linux (admin + reboot)?') {
    $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    if (-not $isAdmin) { Err 'Fix 4 needs Administrator. Re-open PowerShell as admin and re-run with -ApplyFixes.' }
    else {
      Enable-WindowsOptionalFeature -Online -FeatureName VirtualMachinePlatform -All -NoRestart | Out-Null
      Enable-WindowsOptionalFeature -Online -FeatureName Microsoft-Windows-Subsystem-Linux -All -NoRestart | Out-Null
      Warn 'Features enabled. REBOOT Windows now, then reopen Docker Desktop.'
    }
  }
}

# ---------------------------------------------------------------
Section 'PHASE 3: VERIFICATION'

if (Test-Engine) {
  & docker version
  Ok 'Engine responds. Running hello-world...'
  & docker run --rm hello-world
  if ($LASTEXITCODE -eq 0) { Ok 'SUCCESS: hello-world ran - the Docker engine is fully operational.' }
  else { Warn 'hello-world failed - send back the output of: docker info' }
} else {
  & docker version
  Err 'Engine still not responding. Remaining manual options:'
  Info '1) Reboot Windows (required after Fix 2 / Fix 4), then reopen Docker Desktop.'
  Info '2) Disable VPN / antivirus interference with the "vEthernet (WSL)" adapter and retry.'
  Info '3) Free disk space on the LOCALAPPDATA drive if it is below 10 GB.'
  Info '4) LAST RESORT ONLY (manual, not run by this script): Docker Desktop > Troubleshoot > Clean / Purge data.'
  Info '   It removes local images/containers only - it never touches your repo, your backups, or your files.'
  exit 1
}
