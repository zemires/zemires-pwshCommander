<#
.SYNOPSIS
  Measures a pwshCommander build from outside: cold start, memory, terminal throughput, sizes.

.DESCRIPTION
  Used to compare the Electron and Tauri builds (docs/design/plans/2026-12-16-tauri-prototype.md).
  Nothing in the app or the bridge is changed for it:

  - Cold start: process launch until the main window's title changes from "pwshCommander" to a
    folder, which happens once the first panel listing is in (App.tsx sets document.title).
  - Memory: working set and private bytes of the app's process tree 10 s after start, without
    pwsh.exe and its children (the same for both builds). The console host (OpenConsole/conhost)
    counts as the app's.
  - Throughput: a temporary %APPDATA%\pwshCommander\startup.ps1 times
    `1..200000 | % { $_ } | Out-Host` (into the app's terminal) and the same into Out-Null; the
    difference is the cost of the terminal path (ConPTY, the app's reader, the IPC to the page).
    ConPTY applies back-pressure only up to the app's reader, so xterm's rendering is not included.
    Most of that time is pwsh formatting line by line (a plain console window takes ~75 % of it), so
    it also times one ~3 MB [Console]::Out.Write of 200 000 lines with non-ASCII (bulk), which loads
    the terminal path itself.
  - Sizes: the installer, and the folder holding the exe.

  The app writes the real %APPDATA%\pwshCommander (Electron ignores an APPDATA override), so
  config.json, session.json and any startup.ps1 are backed up first and restored at the end.
  Updates are pointed at a dead loopback feed so no update check runs during the measurement.

.EXAMPLE
  pwsh scripts/bench.ps1 -Exe dist/win-unpacked/pwshCommander.exe -Installer (gi dist/*.exe)
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)] [string] $Exe,
  [string] $Installer,
  [int] $Runs = 5,
  [int] $StartTimeoutSec = 60,
  [int] $SettleSec = 10
)
$ErrorActionPreference = 'Stop'

$Exe = (Resolve-Path -LiteralPath $Exe).ProviderPath
$appDir = Join-Path ([Environment]::GetFolderPath('ApplicationData')) 'pwshCommander'
$startup = Join-Path $appDir 'startup.ps1'
$resultFile = Join-Path ([IO.Path]::GetTempPath()) 'pc-bench.json'
$backupDir = Join-Path ([IO.Path]::GetTempPath()) "pc-bench-backup-$PID"

function Get-Tree([int] $RootId) {
  $all = Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, Name
  $byParent = $all | Group-Object ParentProcessId -AsHashTable -AsString
  $out = [Collections.Generic.List[object]]::new()
  $queue = [Collections.Generic.Queue[int]]::new()
  $queue.Enqueue($RootId)
  $root = $all | Where-Object ProcessId -EQ $RootId
  if ($root) { $out.Add($root) }
  while ($queue.Count) {
    $id = $queue.Dequeue()
    foreach ($c in @($byParent["$id"])) {
      if (-not $c) { continue }
      # pwsh and everything it starts is the user's session, the same in both builds.
      if ($c.Name -ieq 'pwsh.exe') { continue }
      $out.Add($c); $queue.Enqueue([int]$c.ProcessId)
    }
  }
  $out
}

function Measure-Tree([int] $RootId) {
  $ws = 0L; $priv = 0L; $names = @{}
  foreach ($p in Get-Tree $RootId) {
    $proc = Get-Process -Id $p.ProcessId -ErrorAction SilentlyContinue
    if (-not $proc) { continue }
    $ws += $proc.WorkingSet64; $priv += $proc.PrivateMemorySize64
    $names[$p.Name] = 1 + [int]$names[$p.Name]
  }
  [pscustomobject]@{ WorkingSetMb = [math]::Round($ws / 1MB, 1); PrivateMb = [math]::Round($priv / 1MB, 1); Processes = $names }
}

function Stop-Tree([int] $RootId) {
  $all = Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId
  $ids = [Collections.Generic.List[int]]::new(); $ids.Add($RootId)
  for ($i = 0; $i -lt $ids.Count; $i++) {
    foreach ($c in $all | Where-Object ParentProcessId -EQ $ids[$i]) { $ids.Add([int]$c.ProcessId) }
  }
  # Children first; a forced stop never installs a pending update.
  for ($i = $ids.Count - 1; $i -ge 0; $i--) { Stop-Process -Id $ids[$i] -Force -ErrorAction SilentlyContinue }
}

function Start-App {
  $psi = [Diagnostics.ProcessStartInfo]::new($Exe)
  $psi.UseShellExecute = $false
  $psi.WorkingDirectory = Split-Path $Exe
  $psi.Environment['PWSHCMD_UPDATE_URL'] = 'http://127.0.0.1:9/'
  [Diagnostics.Process]::Start($psi)
}

function Wait-Title([Diagnostics.Process] $Proc, [Diagnostics.Stopwatch] $Sw) {
  while ($Sw.Elapsed.TotalSeconds -lt $StartTimeoutSec) {
    $Proc.Refresh()
    if ($Proc.HasExited) { throw "The app exited during start (code $($Proc.ExitCode))." }
    $t = $Proc.MainWindowTitle
    if ($t -and $t -ne 'pwshCommander') { return $Sw.Elapsed.TotalMilliseconds }
    Start-Sleep -Milliseconds 20
  }
  throw "No folder in the window title after $StartTimeoutSec s."
}

function Get-Median([double[]] $Values) {
  $s = $Values | Sort-Object
  if (-not $s) { return $null }
  $n = @($s).Count
  if ($n % 2) { return $s[[int][math]::Floor($n / 2)] }
  ($s[$n / 2 - 1] + $s[$n / 2]) / 2
}

function Get-FolderMb([string] $Path) {
  [math]::Round(((Get-ChildItem -LiteralPath $Path -Recurse -File -Force | Measure-Object Length -Sum).Sum) / 1MB, 1)
}

$throughputScript = @"
`$__pcBenchOut = (Measure-Command { 1..200000 | ForEach-Object { `$_ } | Out-Host }).TotalMilliseconds
`$__pcBenchNull = (Measure-Command { 1..200000 | ForEach-Object { `$_ } | Out-Null }).TotalMilliseconds
`$__pcBenchText = (1..200000 | ForEach-Object { "line `$_ ü😀" }) -join "``n"
`$__pcBenchBulk = (Measure-Command { [Console]::Out.Write(`$__pcBenchText); [Console]::Out.Flush() }).TotalMilliseconds
@{ hostMs = `$__pcBenchOut; nullMs = `$__pcBenchNull; bulkMs = `$__pcBenchBulk } | ConvertTo-Json | Set-Content -LiteralPath '$resultFile' -Encoding utf8
Remove-Variable __pcBenchOut, __pcBenchNull, __pcBenchText, __pcBenchBulk
"@

New-Item -ItemType Directory -Force $backupDir | Out-Null
foreach ($f in 'config.json', 'session.json', 'startup.ps1') {
  $src = Join-Path $appDir $f
  if (Test-Path -LiteralPath $src) { Copy-Item -LiteralPath $src -Destination $backupDir -Force }
}

$starts = @(); $rss = @(); $tput = @()
try {
  if (Test-Path -LiteralPath $startup) { Remove-Item -LiteralPath $startup -Force }

  for ($i = 1; $i -le $Runs; $i++) {
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $p = Start-App
    try {
      $ms = Wait-Title $p $sw
      Start-Sleep -Seconds $SettleSec
      $m = Measure-Tree $p.Id
      $starts += $ms; $rss += $m
      Write-Host ("start {0}/{1}: {2:n0} ms, ws {3} MB, private {4} MB" -f $i, $Runs, $ms, $m.WorkingSetMb, $m.PrivateMb)
    } finally { Stop-Tree $p.Id }
    Start-Sleep -Seconds 2
  }

  Set-Content -LiteralPath $startup -Value $throughputScript -Encoding utf8
  for ($i = 1; $i -le $Runs; $i++) {
    if (Test-Path -LiteralPath $resultFile) { Remove-Item -LiteralPath $resultFile -Force }
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $p = Start-App
    try {
      while (-not (Test-Path -LiteralPath $resultFile)) {
        if ($sw.Elapsed.TotalSeconds -gt $StartTimeoutSec + 120) { throw 'No throughput result.' }
        if ($p.HasExited) { throw "The app exited (code $($p.ExitCode))." }
        Start-Sleep -Milliseconds 100
      }
      Start-Sleep -Milliseconds 200
      $r = Get-Content -LiteralPath $resultFile -Raw | ConvertFrom-Json
      $tput += $r
      Write-Host ("throughput {0}/{1}: host {2:n0} ms, null {3:n0} ms, bulk {4:n0} ms" -f $i, $Runs, $r.hostMs, $r.nullMs, $r.bulkMs)
    } finally { Stop-Tree $p.Id }
    Start-Sleep -Seconds 2
  }
} finally {
  if (Test-Path -LiteralPath $startup) { Remove-Item -LiteralPath $startup -Force }
  foreach ($f in Get-ChildItem -LiteralPath $backupDir -File) { Copy-Item -LiteralPath $f.FullName -Destination $appDir -Force }
  Remove-Item -LiteralPath $backupDir -Recurse -Force
  if (Test-Path -LiteralPath $resultFile) { Remove-Item -LiteralPath $resultFile -Force }
}

[ordered]@{
  exe             = $Exe
  runs            = $Runs
  coldStartMs     = [math]::Round((Get-Median $starts))
  idleRssMb       = Get-Median ($rss | ForEach-Object WorkingSetMb)
  idlePrivateMb   = Get-Median ($rss | ForEach-Object PrivateMb)
  processes       = $rss[-1].Processes
  ptyHostMs       = [math]::Round((Get-Median ($tput | ForEach-Object hostMs)))
  ptyNullMs       = [math]::Round((Get-Median ($tput | ForEach-Object nullMs)))
  ptyThroughputMs = [math]::Round((Get-Median ($tput | ForEach-Object { $_.hostMs - $_.nullMs })))
  ptyBulkMs       = [math]::Round((Get-Median ($tput | ForEach-Object bulkMs)))
  installerMb     = if ($Installer) { [math]::Round((Get-Item -LiteralPath $Installer).Length / 1MB, 1) } else { $null }
  unpackedMb      = Get-FolderMb (Split-Path $Exe)
  samples         = [ordered]@{ startMs = $starts; rss = $rss; throughput = $tput }
} | ConvertTo-Json -Depth 5
