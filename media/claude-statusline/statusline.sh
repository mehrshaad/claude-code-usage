#!/bin/sh
# Claude Code status line from the Claude Code Usage Meter VS Code extension.
# The extension copies this file to ~/.claude/claude-code-meter/ and rewrites it there.
#
# Claude Code pipes its status JSON on stdin. This first runs the status line
# that was configured before the extension's (PREV_CMD in state.env), with the
# same input, and prints its output unchanged. Then it adds one row: the 5-hour
# limit, or the weekly limit when the account has no 5-hour window.
# Claude Code's figures only move when this session gets a reply, so a reading
# the extension took from the account in the last 5 minutes (live.env) wins.
# Any failure leaves that part out. It always exits 0.

dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
PREV_CMD=''
STYLE=halfblocks
WIDTH=10
WARN=60
DANGER=85
COLORS=1
[ -f "$dir/state.env" ] && . "$dir/state.env"

# The x keeps a trailing newline, so the previous status line gets the input byte for byte.
input=$(cat; printf x)
input=${input%x}

if [ -n "$PREV_CMD" ]; then
  # Claude Code shows nothing from a status line that fails, so neither does this.
  if prev=$(printf '%s' "$input" | sh -c "$PREV_CMD" 2>/dev/null) && [ -n "$prev" ]; then
    printf '%s\n' "$prev"
  fi
fi

flat=$(printf '%s' "$input" | tr -d '\n\r')
window() { printf '%s' "$flat" | sed -n "s/.*\"$1\"[[:space:]]*:[[:space:]]*{\([^}]*\)}.*/\1/p"; }
number() { printf '%s' "$2" | sed -n "s/.*\"$1\"[[:space:]]*:[[:space:]]*\(-\{0,1\}[0-9][0-9.eE+-]*\).*/\1/p"; }

now=$(date +%s)
LIVE_AT=0
LIVE_5H=''
LIVE_5H_RESET=''
LIVE_WEEK=''
LIVE_WEEK_RESET=''
[ -f "$dir/live.env" ] && . "$dir/live.env"

# Prints "percent resets" for one window: the live reading while it is fresh and
# its window has not reset, unless Claude Code reports more for the same window.
pick() {
  body=$(window "$1")
  awk -v sp="$(number used_percentage "$body")" -v sr="$(number resets_at "$body")" \
      -v lp="$2" -v lr="$3" -v at="$LIVE_AT" -v now="$now" 'BEGIN {
    live = (lp != "" && now - at <= 300 && (lr == "" || lr + 0 > now + 0))
    if (!live) { if (sp != "") print sp, (sr == "" ? 0 : sr); exit }
    d = sr - lr; if (d < 0) d = -d
    if (sp != "" && sr != "" && lr != "" && d < 300 && sp + 0 > lp + 0) print sp, sr
    else print lp, (lr == "" ? 0 : lr)
  }'
}

label=5h
got=$(pick five_hour "$LIVE_5H" "$LIVE_5H_RESET")
if [ -z "$got" ]; then
  label=week
  got=$(pick seven_day "$LIVE_WEEK" "$LIVE_WEEK_RESET")
fi
[ -z "$got" ] && exit 0
pct=${got% *}
resets=${got#* }

# The same meter the extension draws in the VS Code status bar. Styles drawn
# from the extension's own icon font cannot render in a terminal: they fall
# back to half-step blocks.
awk -v pct="$pct" -v resets="${resets:-0}" -v now="$now" -v style="$STYLE" \
    -v width="$WIDTH" -v warn="$WARN" -v danger="$DANGER" -v colors="$COLORS" -v label="$label" '
function rep(s, n,   r) { r = ""; while (n-- > 0) r = r s; return r }
function half(x) { return int(x + 0.5) }
BEGIN {
  np = 0
  if (style == "blocks") { full = "█"; empty = "░" }
  else if (style == "bars") { full = "▮"; empty = "▯" }
  else if (style == "braille") { full = "⣿"; empty = "⣀"; np = 4; p[1] = "⣀"; p[2] = "⣤"; p[3] = "⣶" }
  else if (style == "ascii") { full = "#"; empty = "-" }
  else {
    style = "halfblocks"; full = "█"; empty = "░"; np = 8
    p[1] = "▏"; p[2] = "▎"; p[3] = "▍"; p[4] = "▌"; p[5] = "▋"; p[6] = "▊"; p[7] = "▉"
  }
  w = width + 0; v = pct + 0
  f = v / 100; if (f < 0) f = 0; if (f > 1) f = 1
  exact = f * w; filled = int(exact)
  if (np > 0 && filled < w) {
    i = half((exact - filled) * np); if (i > np - 1) i = np - 1
    part = (i > 0) ? p[i] : ""
    body = rep(full, filled) part rep(empty, w - filled - (part != "" ? 1 : 0))
  } else {
    whole = half(exact); if (whole > w) whole = w
    body = rep(full, whole) rep(empty, w - whole)
  }
  if (style == "ascii") body = "[" body "]"
  row = sprintf("%s %s %3d%%", label, body, half(v))
  if (resets + 0 > 0) {
    total = int(((resets - now) > 0 ? (resets - now) : 0) / 60); h = int(total / 60)
    if (h >= 24) dur = sprintf("%dd%02dh", int(h / 24), h % 24)
    else if (h > 0) dur = sprintf("%dh%02dm", h, total % 60)
    else dur = total "m"
    row = row " · " dur
  }
  if (colors == "1") {
    if (v >= danger + 0) row = "\033[31m" row "\033[0m"
    else if (v >= warn + 0) row = "\033[33m" row "\033[0m"
  }
  print row
}'
exit 0
