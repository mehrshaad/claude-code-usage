# Claude Code status line from the Claude Code Usage Meter VS Code extension.
# The extension copies this file to ~/.claude/claude-code-meter/ and rewrites it there.
#
# Claude Code pipes its status JSON on stdin. This first runs the status line
# that was configured before the extension's (state.json "previous"), with the
# same input, and prints its output unchanged. Then it adds one row: the 5-hour
# limit, or the weekly limit when the account has no 5-hour window.
# Claude Code's figures only move when this session gets a reply, so a reading
# the extension took from the account in the last 5 minutes (live.json) wins.
# Any failure leaves that part out. It always exits 0.

$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
$rows = New-Object System.Collections.Generic.List[string]

function Read-Stdin {
  $ms = New-Object System.IO.MemoryStream
  [Console]::OpenStandardInput().CopyTo($ms)
  return $utf8.GetString($ms.ToArray())
}

# One argument, quoted the way the C runtime and MSYS bash parse a Windows command line.
function Quote-Arg([string]$s) {
  $sb = New-Object System.Text.StringBuilder
  [void]$sb.Append('"')
  $slashes = 0
  foreach ($ch in $s.ToCharArray()) {
    if ($ch -eq '\') { $slashes++; continue }
    if ($ch -eq '"') { [void]$sb.Append('\' * ($slashes * 2 + 1)) } else { [void]$sb.Append('\' * $slashes) }
    [void]$sb.Append($ch)
    $slashes = 0
  }
  [void]$sb.Append('\' * ($slashes * 2))
  [void]$sb.Append('"')
  return $sb.ToString()
}

# The previous status line, run through the shell Claude Code would have used for it.
function Invoke-Previous($state, [string]$raw) {
  $command = [string]$state.previous.command
  if (-not $command) { return }
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  if ($state.shell) {
    $psi.FileName = [string]$state.shell
    $psi.Arguments = '-c ' + (Quote-Arg $command)
  } else {
    $psi.FileName = 'powershell.exe'
    $psi.Arguments = '-NoProfile -Command ' + (Quote-Arg $command)
  }
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardInput = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.StandardOutputEncoding = $utf8
  $p = [System.Diagnostics.Process]::Start($psi)
  $out = $p.StandardOutput.ReadToEndAsync()
  $null = $p.StandardError.ReadToEndAsync()
  try {
    $bytes = $utf8.GetBytes($raw)
    $p.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length)
    $p.StandardInput.Close()
  } catch {}
  if (-not $p.WaitForExit(5000)) {
    # The whole tree: a child left running would hold the output pipe open.
    try { & taskkill.exe /T /F /PID $p.Id 2>&1 | Out-Null } catch {}
    return
  }
  # Claude Code shows nothing from a status line that fails, so neither does this.
  if ($p.ExitCode -ne 0) { return }
  $text = $out.Result.TrimEnd("`r", "`n")
  if ($text) { $rows.Add($text) }
}

function Round-Half([double]$x) { return [int][math]::Floor($x + 0.5) }

function Format-Duration([double]$ms) {
  $total = [int][math]::Floor([math]::Max(0.0, $ms) / 60000.0)
  $h = [int][math]::Floor($total / 60)
  if ($h -ge 24) { return ('{0}d{1:00}h' -f [int][math]::Floor($h / 24), ($h % 24)) }
  if ($h -gt 0) { return ('{0}h{1:00}m' -f $h, ($total % 60)) }
  return "${total}m"
}

# The same meter the extension draws in the VS Code status bar. Styles drawn
# from the extension's own icon font cannot render in a terminal: they fall
# back to half-step blocks.
function Format-Meter([double]$percent, [int]$width, [string]$style) {
  $full = [string][char]0x2588; $empty = [string][char]0x2591; $steps = $null
  switch ($style) {
    'blocks' { }
    'bars' { $full = [string][char]0x25AE; $empty = [string][char]0x25AF }
    'braille' { $full = [string][char]0x28FF; $empty = [string][char]0x28C0; $steps = @('', [string][char]0x28C0, [string][char]0x28E4, [string][char]0x28F6) }
    'ascii' { $full = '#'; $empty = '-' }
    default { $style = 'halfblocks'; $steps = @('', [string][char]0x258F, [string][char]0x258E, [string][char]0x258D, [string][char]0x258C, [string][char]0x258B, [string][char]0x258A, [string][char]0x2589) }
  }
  $exact = [math]::Max(0.0, [math]::Min(1.0, $percent / 100.0)) * $width
  $filled = [int][math]::Floor($exact)
  if ($steps -and $filled -lt $width) {
    $i = [math]::Min($steps.Count - 1, (Round-Half (($exact - $filled) * $steps.Count)))
    $partial = $steps[$i]
    $rest = $width - $filled - $(if ($partial) { 1 } else { 0 })
    $body = ($full * $filled) + $partial + ($empty * $rest)
  } else {
    $whole = [math]::Min($width, (Round-Half $exact))
    $body = ($full * $whole) + ($empty * ($width - $whole))
  }
  if ($style -eq 'ascii') { return "[$body]" }
  return $body
}

# The live reading while it is fresh and its window has not reset, unless
# Claude Code reports more for the same window.
function Select-Window($fromClaude, $fromLive, [double]$liveAt, [double]$now) {
  $claudeOk = $null -ne $fromClaude -and $null -ne $fromClaude.used_percentage
  $liveOk = $null -ne $fromLive -and $null -ne $fromLive.used_percentage -and ($now - $liveAt) -le 300 -and
    ($null -eq $fromLive.resets_at -or [double]$fromLive.resets_at -gt $now)
  if (-not $liveOk) { if ($claudeOk) { return $fromClaude } else { return $null } }
  if ($claudeOk -and $null -ne $fromClaude.resets_at -and $null -ne $fromLive.resets_at -and
      [math]::Abs([double]$fromClaude.resets_at - [double]$fromLive.resets_at) -lt 300 -and
      [double]$fromClaude.used_percentage -gt [double]$fromLive.used_percentage) { return $fromClaude }
  return $fromLive
}

function Format-Row([string]$raw, $state, $live) {
  $limits = $null
  try { $limits = ($raw | ConvertFrom-Json).rate_limits } catch {}
  $nowSec = [double][DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
  $liveAt = 0.0
  if ($live -and $live.fetched_at) { $liveAt = [double]$live.fetched_at }
  $label = '5h'; $window = Select-Window $limits.five_hour $live.five_hour $liveAt $nowSec
  if ($null -eq $window) { $label = 'week'; $window = Select-Window $limits.seven_day $live.seven_day $liveAt $nowSec }
  if ($null -eq $window) { return $null }

  $style = 'halfblocks'; $width = 10; $warn = 60; $danger = 85; $colors = $true
  if ($state) {
    if ($state.style) { $style = [string]$state.style }
    if ($state.width) { $width = [int]$state.width }
    if ($state.warn) { $warn = [double]$state.warn }
    if ($state.danger) { $danger = [double]$state.danger }
    if ($null -ne $state.colors) { $colors = [bool]$state.colors }
  }
  $percent = [double]$window.used_percentage
  $row = '{0} {1} {2,3}%' -f $label, (Format-Meter $percent $width $style), (Round-Half $percent)
  if ($window.resets_at) {
    $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    $row += ' ' + [char]0x00B7 + ' ' + (Format-Duration (([double]$window.resets_at) * 1000 - $now))
  }
  if ($colors) {
    $esc = [char]27
    if ($percent -ge $danger) { $row = "$esc[31m$row$esc[0m" }
    elseif ($percent -ge $warn) { $row = "$esc[33m$row$esc[0m" }
  }
  return $row
}

try {
  $raw = Read-Stdin
  $state = $null
  try { $state = [System.IO.File]::ReadAllText((Join-Path $PSScriptRoot 'state.json'), $utf8) | ConvertFrom-Json } catch {}
  if ($state -and $state.previous) { try { Invoke-Previous $state $raw } catch {} }
  $live = $null
  try { $live = [System.IO.File]::ReadAllText((Join-Path $PSScriptRoot 'live.json'), $utf8) | ConvertFrom-Json } catch {}
  try { $row = Format-Row $raw $state $live; if ($row) { $rows.Add($row) } } catch {}
} catch {}

if ($rows.Count -gt 0) {
  $bytes = $utf8.GetBytes(($rows -join "`n") + "`n")
  $stdout = [Console]::OpenStandardOutput()
  $stdout.Write($bytes, 0, $bytes.Length)
  $stdout.Flush()
}
exit 0
