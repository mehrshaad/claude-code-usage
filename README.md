# Claude Code Usage Meter

Live Claude Code usage in the VS Code status bar — session and weekly rate-limit meter, token and cost tracking, per-model and per-session breakdown.

A usage monitor for Claude Code that shows how much of your Claude session limit and weekly limit you have burned, how many tokens and dollars each model and session has cost, and how fast you are burning through the current window. Works with Claude Pro, Max and API accounts.

Reads the transcripts Claude Code already writes to `~/.claude/projects` and turns them into a meter you can glance at while you work. Nothing leaves your machine.

## What it shows

**Status bar** — a chunk meter for the current session limit, percent used, and time until it resets:

```
██████▎░░░  62% · 1h47m
```

The item turns amber at the warning threshold and red at the danger threshold. Click it to open the dashboard, or set it to cycle between block / week / today / session.

Width is fixed for every value — percentages reserve three digits and durations are always `NhNNm` (`NdNNh` from a day out) — so nothing in the status bar cluster shifts as the numbers tick.

Eight meter styles are available. The default, `halfblocks` (`██████▎░░░`), resolves to ~1.25% per cell and creeps rather than stepping. Block elements share a single advance width in every monospace font, so the meter never changes size as it fills.

`circles` (`●●●●●●◔○○○`) resolves to 2.5% per cell — four times finer than the block meters — and the partial cell is the easiest to spot mid-glance; but mixes Unicode blocks — `○`, `●` and `◔` come from different ranges and many editor fonts draw them at visibly different sizes. Try it, and fall back to `circleHalves` or `ticks` (`▰▰▰▰▰▰▱▱▱▱`) if it looks uneven. `halfblocks` resolves to ~1.25% and creeps rather than steps, and `ascii` renders anywhere.

**Dashboard** — a side panel with:

- session and weekly limit gauges, with a caret marking where the current burn rate lands by reset
- the session gauge as a bar or, with `claudeUsage.dashboard.gaugeStyle`, a ring where the projection tick reads as a position in the window
- per-model weekly figures when your account is connected
- today, active session, burn rate (tokens/min) and total tiles
- per-model table with tokens, cost and message counts
- live session list, active sessions marked
- 30-day history bars

## Install

From the VS Code Marketplace: search **Claude Code Usage Meter**.

From a `.vsix`:

```bash
code --install-extension claude-code-meter-0.4.0.vsix
```

## How the numbers are built

Every assistant message Claude Code writes carries a `usage` block. This extension sums them, with three corrections that matter:

- **Deduplication.** One logical assistant message is written as several JSONL lines (one per content block), and resumed sessions copy earlier lines verbatim. Lines are keyed on `(message.id, requestId)`, so nothing is counted twice — without this, totals roughly double.
- **Cache tiers are priced apart.** `cache_creation` splits into 5-minute and 1-hour TTLs, billed at 1.25× and 2× the input rate. They are costed separately, not lumped together.
- **Subagents count.** Sidechain messages are real usage and are included by default (`claudeUsage.includeSubagents` turns them off).

Only bytes appended since the last pass are parsed, so a refresh costs a few milliseconds even with tens of thousands of transcripts on disk. A filesystem watcher triggers a refresh the moment Claude Code writes, with polling as a fallback.

### Where the percentages come from

**Limit percentages cannot be derived from transcript tokens.** Claude computes them server-side, and they are weighted very differently from raw usage: a session window holding 68M transcript tokens reports single-digit utilization, because cache reads — which dominate every total — barely count toward the limit. Any extension that sums JSONL tokens and calls the result a percentage is guessing, and will be wrong by an order of magnitude.

So percentages come from your account, the same source `/usage` reads — using the Claude Code sign-in already on this machine. There is nothing to set up: if you are signed in to Claude Code, the session and weekly gauges match `/usage` exactly, including the per-model weekly figures. macOS asks once for keychain access the first time VS Code reads it.

### Connecting your account

The extension uses the token Claude Code saves when you sign in. You never copy a token by hand.

1. **Sign in to Claude Code.** In any terminal, run `claude`, type `/login`, choose your Claude subscription account (Pro or Max) and finish in the browser. If `/usage` already works in Claude Code, you are signed in: skip to step 3.
2. **Reload VS Code** with **Developer: Reload Window**. On macOS, VS Code asks for keychain access the first time; choose **Always Allow**.
3. **Check it.** The status bar shows a plain percentage, such as `14%`, not `~14%`. **Claude Usage: Show Diagnostics** shows **Credential found** as `claude-code` and **Percentage source** as `account`.

Claude Code keeps the sign-in in the macOS keychain, or in `~/.claude/.credentials.json` on Windows and Linux (under `CLAUDE_CONFIG_DIR` if you set it). It renews the token itself, so the connection lasts as long as you stay signed in.

**Do not use `claude setup-token` for this.** Its long-lived token, also the one read from `CLAUDE_CODE_OAUTH_TOKEN`, is limited to inference. Reading usage needs the `user:profile` scope, so the usage endpoint refuses it ([anthropics/claude-code#81015](https://github.com/anthropics/claude-code/issues/81015)). The extension saves it, but percentages stay estimates.

**Claude Usage: Connect Account** stores a token you paste in VS Code's encrypted secret storage, and **Claude Usage: Disconnect Account** removes it. A pasted token only works if it has the `user:profile` scope, and those come from a Claude Code sign-in and expire, so signing in on this machine is the route that keeps working.

### Estimates without an account

The meter works without connecting anything. With no account, percentages are estimated against a plan ceiling and shown with a tilde — `~14%` — so an estimate never reads as a measurement. `claudeUsage.plan` picks the ceiling; `auto` infers your plan from the largest block this machine has reached.

Be clear about what these are worth: Anthropic publishes limits as percentages, never as token counts, so any token-based ceiling is a model. The presets here are back-calculated from a measured account — 159M counted tokens reported as 60% of a session, 1.82B as 38% of a week — rather than guessed. They are still only as good as that one observation: the weighting Anthropic applies is not public, and cache reads appear to count for far less toward a limit than they contribute to these totals, so an account whose traffic has a different shape will read proportionally wrong. **Claude Usage: Calibrate Estimate from /usage** fixes that in ten seconds: enter the percentage Claude Code reports and the ceiling is derived from the tokens counted here. Connect your account and the tilde disappears along with the guesswork.

Without a sign-in the extension still works — tokens, cost, burn rate, per-model and per-session breakdowns, all local — but it shows **no percentage**, rather than a fabricated one. If you want a meter anyway, set `claudeUsage.blockTokenLimit` and `claudeUsage.weeklyTokenLimit` to ceilings of your own choosing.

Costs use the published per-million-token API rates, including cache write and read multipliers. On a subscription the dollar figure is notional — what the same traffic would cost on the API. Turn it off with `claudeUsage.cost.enabled`, or override rates per model with `claudeUsage.cost.pricing`.

## Session memory (Windows)

Every Claude Code session keeps its whole process running while it waits for you: the `claude` process and each MCP server it started, typically 250–500 MB together. `/clear` does not give any of it back: the cleared conversation stays inside the running process, so it can be restored from the rewind menu.

The extension frees that memory for sessions running in this window's terminals. It is on by default; turn it off with `claudeUsage.unload.enabled`:

- **Idle sessions are unloaded.** A session that has waited for you longer than `claudeUsage.unload.idleMinutes` exits, the way two Ctrl+C would end it. The conversation stays on disk. Focus the terminal again and it runs `claude --resume <id>` there, with the flags the session was started with.
- **`/clear` restarts the process.** Right after `/clear` (once its start-up hooks finish, a few seconds), the session exits and a fresh `claude` starts in the same terminal. Anything typed in those seconds is lost.

It leaves a session alone when:

- it is working, or it is the terminal you are looking at;
- it runs a command, such as a background dev server, that exiting would stop;
- it does not exit on Ctrl+C (it is never killed).

What it does is logged in the **Claude Usage: Sessions** output channel.

## In Claude Code

The meter also shows inside Claude Code, in its status line: the row under the prompt.

```
5h █████▏░░░░  51% · 2h35m
```

It shows the 5-hour limit, or the weekly limit (`week`) on accounts without a 5-hour window. It turns yellow and red at the status bar's warning and danger levels (even with the status bar's colours off), and uses the status bar's meter style and width (styles drawn from the extension's own font fall back to half-step blocks in a terminal). The figures are the account's own, the same ones `/usage` shows, so the row keeps moving while the session sits idle and other sessions use the limit. The extension passes on its latest reading, taken every minute (`claudeUsage.apiPollSeconds`); without a reading less than 5 minutes old (VS Code closed, or no account connected), the row shows the figures Claude Code passes, which only move when that session gets a reply. Claude Code refreshes the row every 30 seconds. Pro, Max and Ultra plans.

It is on by default. Turn it off with **Show in Claude Code** in the settings panel, or `claudeUsage.claudeStatusLine.enabled`.

How it fits in:

- **It writes one setting.** The extension sets `statusLine` in `~/.claude/settings.json` to a small script it keeps in `~/.claude/claude-code-meter/`, next to its latest reading (`live.json`). Only that entry changes; the rest of the file stays byte for byte as it was.
- **Your status line keeps working.** If you already had one, the script runs it first with exactly the same input and shows its output unchanged, then adds the meter below it.
- **Off puts it back.** Turning the setting off, or uninstalling the extension, restores the status line you had before, byte for byte, or removes the entry if there was none.
- **Something else can take over.** If another tool replaces the status line later, the extension leaves it alone when turned off, and wraps the new one the next time VS Code starts with the setting on.
- A `statusLine` in a project's `.claude/settings.json` overrides the user one, so the meter does not show in that project. With `disableAllHooks` on, Claude Code runs no status line at all.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `claudeUsage.source` | `auto` | Where percentages come from: account, transcripts, or auto |
| `claudeUsage.apiPollSeconds` | `60` | How often to refresh limits from your account |
| `claudeUsage.blockTokenLimit` | `0` | Fallback block ceiling when not connected (`0` = no meter) |
| `claudeUsage.weeklyTokenLimit` | `0` | Fallback weekly ceiling when not connected (`0` = no meter) |
| `claudeUsage.blockHours` | `5` | Length of a usage block |
| `claudeUsage.weeklyMode` | `rolling7d` | Rolling 168 hours or calendar week |
| `claudeUsage.weekStartsOn` | `monday` | First day of the calendar week |
| `claudeUsage.statusBar.metric` | `block` | Primary metric: block / week / today / session |
| `claudeUsage.statusBar.meterStyle` | `halfblocks` | `halfblocks`, `blocks`, `circles`, `ticks`, `bars`, `braille`, `ascii`, `sparkline` |
| `claudeUsage.dashboard.gaugeStyle` | `bar` | Session gauge shape: `bar` or `ring` |
| `claudeUsage.dashboard.numberFont` | `ui` | Font for numbers: `ui` or `editor` (tabular) |
| `claudeUsage.statusBar.meterWidth` | `10` | Number of meter segments |
| `claudeUsage.statusBar.showTokens` | `false` | Show the raw token total in the status bar |
| `claudeUsage.statusBar.showCost` | `false` | Show cost in the status bar |
| `claudeUsage.statusBar.showReset` | `true` | Show time until the window resets |
| `claudeUsage.statusBar.warnThreshold` | `60` | Percent that turns the item amber |
| `claudeUsage.statusBar.dangerThreshold` | `85` | Percent that turns the item red |
| `claudeUsage.statusBar.clickAction` | `openDashboard` | Click behaviour |
| `claudeUsage.statusBar.alignment` | `right` | Status bar side |
| `claudeUsage.refreshIntervalMs` | `3000` | Polling interval |
| `claudeUsage.watchFiles` | `true` | Refresh immediately on transcript writes |
| `claudeUsage.lookbackDays` | `30` | Days of history to load |
| `claudeUsage.claudeDir` | `""` | Override the Claude Code data directory |
| `claudeUsage.countCacheReads` | `true` | Count cache reads (they dominate totals) |
| `claudeUsage.countCacheWrites` | `true` | Count cache-creation tokens |
| `claudeUsage.includeSubagents` | `true` | Include sidechain (subagent) messages |
| `claudeUsage.projectFilter` | `all` | Count everything or only the open workspace |
| `claudeUsage.cost.enabled` | `true` | Compute and show cost |
| `claudeUsage.cost.pricing` | `{}` | Per-model rate overrides |
| `claudeUsage.dashboard.accentColor` | `#D97757` | Accent colour for gauges |
| `claudeUsage.notifications.thresholds` | `[75, 90]` | Percentages that raise a warning |
| `claudeUsage.claudeStatusLine.enabled` | `true` | Show the limit meter in Claude Code's status line |
| `claudeUsage.unload.enabled` | `true` | Unload idle Claude Code sessions to free memory (Windows) |
| `claudeUsage.unload.idleMinutes` | `30` | Minutes a session waits for you before it is unloaded (`0` = never) |
| `claudeUsage.unload.restartAfterClear` | `true` | Restart the process right after `/clear` |

Full list with descriptions: **Settings → Extensions → Claude Code Usage Meter**.

## Commands

| Command | Description |
| --- | --- |
| `Claude Usage: Open Dashboard` | Reveal the side panel |
| `Claude Usage: Refresh Now` | Force a rescan pass |
| `Claude Usage: Cycle Status Bar Metric` | Switch block / week / today / session |
| `Claude Usage: Connect Account` | Paste a token when no Claude Code sign-in is found (see [Connecting your account](#connecting-your-account)) |
| `Claude Usage: Disconnect Account` | Forget a pasted token |
| `Claude Usage: Toggle Cost Display` | Show or hide dollar figures |
| `Claude Usage: Unload Session in Active Terminal` | Free the active terminal's session now |
| `Claude Usage: Copy Stats to Clipboard` | Copy the current summary |
| `Claude Usage: Calibrate Estimate from /usage` | Derive the ceiling from a percentage Claude reports |
| `Claude Usage: Full Rescan (clear cache)` | Rebuild from disk |

## Privacy

The extension reads local transcript files — only their `usage` counters, model ids, timestamps, session ids and working-directory names, never message content. It has no telemetry and sends nothing anywhere.

For limit percentages it makes exactly one kind of network request: a periodic `GET https://api.anthropic.com/api/oauth/usage` carrying your existing Claude Code credential, which returns your own limit percentages. The credential is read from the local store Claude Code already uses — it is never copied, written elsewhere, or sent anywhere but that endpoint. Set `claudeUsage.source` to `transcripts` to disable the lookup entirely.

## Development

```bash
npm install
npm run compile      # bundle to out/
npm run watch        # rebuild on change
npm run typecheck    # tsc --noEmit
npm run package      # build a .vsix
```

Press <kbd>F5</kbd> in VS Code to launch an Extension Development Host.

## Licence

MIT
