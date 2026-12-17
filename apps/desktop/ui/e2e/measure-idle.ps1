<#
.SYNOPSIS
  Idle memory and CPU of a running DiscVault Next (or DiscVault 0.2), the way
  CI's T1.5 `measure` job reads them (ARCHITECTURE 5.3). Read-only: it only
  looks at processes.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File apps\desktop\ui\e2e\measure-idle.ps1
  Run it with the window open and idle, right after closing to the tray, and
  2 minutes after closing.
#>
param(
  [int]$Seconds = 30,
  [string]$Name = "DiscVaultNext.exe"
)

$MiB = 1MB

function Get-Tree {
  $all = @(Get-CimInstance Win32_Process)
  $roots = @($all | Where-Object { $_.Name -eq $Name } | ForEach-Object { $_.ProcessId })
  if ($roots.Count -eq 0) { throw "$Name is not running" }
  $ids = [System.Collections.Generic.List[uint32]]::new()
  $roots | ForEach-Object { $ids.Add($_) }
  for ($i = 0; $i -lt $ids.Count; $i++) {
    $all | Where-Object { $_.ParentProcessId -eq $ids[$i] } | ForEach-Object { $ids.Add($_.ProcessId) }
  }
  $private = @{}
  Get-CimInstance Win32_PerfRawData_PerfProc_Process | ForEach-Object { $private[[uint32]$_.IDProcess] = [double]$_.WorkingSetPrivate }
  $all | Where-Object { $ids.Contains($_.ProcessId) } | ForEach-Object {
    [pscustomobject]@{
      Id         = $_.ProcessId
      Name       = $_.Name
      Type       = if ($_.CommandLine -match '--type=([\w-]+)') { $Matches[1] } elseif ($_.Name -eq $Name) { 'app' } else { 'browser' }
      WorkingSet = [double]$_.WorkingSetSize
      PrivateWS  = if ($private.ContainsKey([uint32]$_.ProcessId)) { $private[[uint32]$_.ProcessId] } else { 0 }
      Committed  = [double]$_.PrivatePageCount
      Cpu100ns   = [double]$_.UserModeTime + [double]$_.KernelModeTime
    }
  }
}

$before = @{}
Get-Tree | ForEach-Object { $before[$_.Id] = $_.Cpu100ns }
$started = Get-Date
Start-Sleep -Seconds $Seconds
$after = @(Get-Tree)
$secs = ((Get-Date) - $started).TotalSeconds

$rows = $after | ForEach-Object {
  $was = if ($before.ContainsKey($_.Id)) { $before[$_.Id] } else { $_.Cpu100ns }
  [pscustomobject]@{
    Process          = "$($_.Name) ($($_.Type))"
    'PrivateWS MiB'  = [math]::Round($_.PrivateWS / $MiB, 1)
    'WorkingSet MiB' = [math]::Round($_.WorkingSet / $MiB, 1)
    'Committed MiB'  = [math]::Round($_.Committed / $MiB, 1)
    'CPU %'          = [math]::Round(($_.Cpu100ns - $was) / 1e7 / $secs * 100, 3)
  }
}
$rows | Format-Table -AutoSize | Out-String | Write-Output

$pws = ($after | Measure-Object PrivateWS -Sum).Sum / $MiB
$ws = ($after | Measure-Object WorkingSet -Sum).Sum / $MiB
$cpu = ($rows | Measure-Object 'CPU %' -Sum).Sum
"Processes: $($after.Count) over $([math]::Round($secs, 1)) s"
"Memory (private working set, the budget): {0:N1} MiB   [summed working sets, reference only: {1:N1} MiB]" -f $pws, $ws
"CPU: {0:N3} % of one core" -f $cpu
""
"Budgets (ARCHITECTURE 5.3): window open <= 220 MB and <= 0.5 % CPU; hidden <= 0.3 % CPU; tray (2 min after close) <= 60 MB and <= 0.1 % CPU."

# What kept the app busy: the app writes events.log in its data folder (a line
# a minute while engine events flow, and what the page still animates 15 s
# after the last one). Read-only here.
foreach ($log in "$env:APPDATA\DiscVault\profiles\next\events.log", "$env:APPDATA\DiscVault\events.log") {
  if (Test-Path $log) {
    ""
    "Last lines of ${log}:"
    Get-Content $log -Tail 15 | Write-Output
  }
}
