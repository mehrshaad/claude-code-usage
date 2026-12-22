// Puts the usage meter in Claude Code's own status line. No vscode import:
// the uninstall hook runs this under plain Node after the extension is gone.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** How the row looks: taken from the extension's status bar settings. */
export interface RowOptions {
  style: string;
  width: number;
  warn: number;
  danger: number;
  colors: boolean;
}

interface State extends RowOptions {
  /** The statusLine setting that was there before, run first and shown above the meter. */
  previous: Record<string, unknown> | null;
  /** Its exact text in settings.json, so turning the meter off restores the file byte for byte. */
  previousText: string | null;
  /** The shell Claude Code runs status lines with on Windows: Git Bash, else PowerShell (null). */
  shell: string | null;
}

const DIR = 'claude-code-meter';
const KEY = 'statusLine';
const SCRIPT = process.platform === 'win32' ? 'statusline.ps1' : 'statusline.sh';
/** Settings a previous status line may rely on; everything else in the object is ours. */
const CARRIED = ['padding', 'refreshInterval', 'hideVimModeIndicator'];
/** Without one, the row would only change when Claude Code has something else to report. */
const DEFAULT_REFRESH_SECONDS = 30;
/** Styles drawn from the extension's icon font cannot render in a terminal. */
const TERMINAL_STYLES = new Set(['halfblocks', 'blocks', 'bars', 'braille', 'ascii']);

export function isOurs(statusLine: unknown): boolean {
  const command = (statusLine as { command?: unknown } | null | undefined)?.command;
  return typeof command === 'string' && /claude-code-meter[\\/]statusline\.(ps1|sh)\b/.test(command);
}

export function commandFor(scriptPath: string, platform = process.platform): string {
  // Forward slashes: Git Bash consumes unquoted backslashes, PowerShell takes either.
  const p = scriptPath.replace(/\\/g, '/');
  return platform === 'win32'
    ? `powershell -NoProfile -ExecutionPolicy Bypass -File "${p}"`
    : `sh '${p.replace(/'/g, `'\\''`)}'`;
}

export function terminalStyle(style: string): string {
  return TERMINAL_STYLES.has(style) ? style : 'halfblocks';
}

/** Claude Code runs status line commands through Git Bash when it is installed. */
export function findGitBash(): string | null {
  const fromEnv = process.env.CLAUDE_CODE_GIT_BASH_PATH;
  if (fromEnv && fs.existsSync(fromEnv)) { return fromEnv; }
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir || !fs.existsSync(path.join(dir, 'git.exe'))) { continue; }
    for (const candidate of [path.join(dir, '..', 'bin', 'bash.exe'), path.join(dir, '..', '..', 'bin', 'bash.exe')]) {
      if (fs.existsSync(candidate)) { return path.resolve(candidate); }
    }
  }
  const standard = path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'bin', 'bash.exe');
  return fs.existsSync(standard) ? standard : null;
}

// --- settings.json, edited in place -----------------------------------------
// Only the statusLine entry's text changes. Re-serialising the whole file would
// rewrite everything else in it: escapes such as \u0026, number formats, layout.

interface Span { keyStart: number; valueStart: number; valueEnd: number }

/** Where a top-level key's value sits in JSON text; skips strings and nested values. */
export function findTopLevel(raw: string, key: string): Span | undefined {
  let i = raw.indexOf('{');
  if (i < 0) { return undefined; }
  i++;
  const ws = () => { while (i < raw.length && /\s/.test(raw[i])) { i++; } };
  const skipString = () => { // at the opening quote; ends after the closing one
    i++;
    while (i < raw.length && raw[i] !== '"') { i += raw[i] === '\\' ? 2 : 1; }
    i++;
  };
  const skipValue = () => {
    if (raw[i] === '"') { skipString(); return; }
    if (raw[i] === '{' || raw[i] === '[') {
      let depth = 0;
      while (i < raw.length) {
        const ch = raw[i];
        if (ch === '"') { skipString(); continue; }
        if (ch === '{' || ch === '[') { depth++; } else if (ch === '}' || ch === ']') { depth--; }
        i++;
        if (depth === 0) { return; }
      }
      return;
    }
    while (i < raw.length && !/[\s,}\]]/.test(raw[i])) { i++; }
  };
  for (;;) {
    ws();
    if (i >= raw.length || raw[i] !== '"') { return undefined; }
    const keyStart = i;
    skipString();
    const name = JSON.parse(raw.slice(keyStart, i)) as string;
    ws();
    if (raw[i] !== ':') { return undefined; }
    i++;
    ws();
    const valueStart = i;
    skipValue();
    if (name === key) { return { keyStart, valueStart, valueEnd: i }; }
    ws();
    if (raw[i] !== ',') { return undefined; }
    i++;
  }
}

function layout(raw: string): { indent: string; eol: string } {
  return { indent: /\n([ \t]+)"/.exec(raw)?.[1] ?? '  ', eol: raw.includes('\r\n') ? '\r\n' : '\n' };
}

/** A value's text as it would sit one level into the file. */
function valueText(value: unknown, raw: string): string {
  const { indent, eol } = layout(raw);
  return JSON.stringify(value, null, indent).split('\n').join(eol + indent);
}

/** The settings text with statusLine set to `text`, or removed when `text` is null. */
export function withStatusLine(raw: string, text: string | null): string {
  const span = findTopLevel(raw, KEY);
  if (span && text !== null) { return raw.slice(0, span.valueStart) + text + raw.slice(span.valueEnd); }
  if (span) {
    let after = span.valueEnd;
    while (after < raw.length && /\s/.test(raw[after])) { after++; }
    if (raw[after] === ',') {
      // Not the last key: drop from the start of its line through the comma.
      let start = span.keyStart;
      while (start > 0 && /[ \t]/.test(raw[start - 1])) { start--; }
      let end = after + 1;
      while (end < raw.length && /[ \t]/.test(raw[end])) { end++; }
      if (raw.startsWith('\r\n', end)) { end += 2; } else if (raw[end] === '\n') { end++; }
      return raw.slice(0, start) + raw.slice(end);
    }
    // The last key: drop the comma before it as well.
    let start = span.keyStart;
    while (start > 0 && /\s/.test(raw[start - 1])) { start--; }
    if (raw[start - 1] === ',') { start--; }
    return raw.slice(0, start) + raw.slice(span.valueEnd);
  }
  if (text === null) { return raw; }
  const { indent, eol } = layout(raw);
  const close = raw.lastIndexOf('}');
  if (close < 0) { return `{${eol}${indent}"${KEY}": ${text}${eol}}${eol}`; }
  let last = close - 1;
  while (last >= 0 && /\s/.test(raw[last])) { last--; }
  const entry = `"${KEY}": ${text}`;
  // The whitespace already inside an empty object stays after the entry, so removing it gives the same text back.
  if (raw[last] === '{') { return raw.slice(0, last + 1) + eol + indent + entry + raw.slice(last + 1); }
  return raw.slice(0, last + 1) + ',' + eol + indent + entry + raw.slice(last + 1);
}

interface Settings { file: string; raw: string; data: Record<string, unknown> }

/** A settings file that does not parse is never written. */
function readSettings(file: string): Settings {
  let raw = '';
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') { throw e; }
  }
  const data = raw.trim() ? JSON.parse(raw.replace(/^\uFEFF/, '')) : {};
  if (!data || typeof data !== 'object' || Array.isArray(data)) { throw new Error('settings.json is not a JSON object'); }
  return { file, raw, data };
}

function writeSettings(s: Settings, next: string): void {
  // Never write something Claude Code could not read back.
  const parsed = JSON.parse(next.replace(/^\uFEFF/, ''));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { throw new Error('edit produced invalid settings'); }
  const tmp = `${s.file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, next, 'utf8');
  fs.renameSync(tmp, s.file);
}

// --- live reading ------------------------------------------------------------

export interface LiveWindow { utilization: number; resetsAt: number | undefined }
export interface LiveReading { fiveHour: LiveWindow | undefined; sevenDay: LiveWindow | undefined; fetchedAt: number }

function writeAtomic(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
}

/**
 * Claude Code passes the status line the limits from the session's own last
 * reply, so an idle session would show a figure frozen while other sessions
 * use the account. The script prefers this reading, the account's own, while
 * it is minutes old. Without a reading (no account connected) the files go,
 * and the script uses what Claude Code passes.
 */
export function writeLive(claudeDir: string, live: LiveReading | undefined): void {
  const dir = path.join(claudeDir, DIR);
  if (!fs.existsSync(path.join(dir, 'state.json'))) { return; }
  const json = path.join(dir, 'live.json');
  const env = path.join(dir, 'live.env');
  if (!live) {
    fs.rmSync(json, { force: true });
    fs.rmSync(env, { force: true });
    return;
  }
  const at = Math.floor(live.fetchedAt / 1000);
  // Another VS Code window may have written a newer reading.
  try { if ((JSON.parse(fs.readFileSync(json, 'utf8')).fetched_at ?? 0) > at) { return; } } catch { /* none yet */ }
  const num = (n: number | undefined) => (typeof n === 'number' && Number.isFinite(n) ? n : undefined);
  const secs = (ms: number | undefined) => (num(ms) === undefined ? undefined : Math.floor(ms! / 1000));
  const win = (w: LiveWindow | undefined) => (w && num(w.utilization) !== undefined
    ? { used_percentage: w.utilization, resets_at: secs(w.resetsAt) ?? null }
    : null);
  const five = win(live.fiveHour);
  const week = win(live.sevenDay);
  writeAtomic(json, JSON.stringify({ fetched_at: at, five_hour: five, seven_day: week }));
  writeAtomic(env, [
    `LIVE_AT=${at}`,
    `LIVE_5H=${five?.used_percentage ?? ''}`,
    `LIVE_5H_RESET=${five?.resets_at ?? ''}`,
    `LIVE_WEEK=${week?.used_percentage ?? ''}`,
    `LIVE_WEEK_RESET=${week?.resets_at ?? ''}`,
    ''
  ].join('\n'));
}

// --- install / remove ---------------------------------------------------------

function readState(dir: string): State | undefined {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')) as State; } catch { return undefined; }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function writeState(dir: string, state: State): void {
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state, null, 2), 'utf8');
  // The sh script reads a sourceable copy: it has no JSON parser to rely on.
  const command = typeof state.previous?.command === 'string' ? state.previous.command : '';
  fs.writeFileSync(path.join(dir, 'state.env'), [
    `PREV_CMD=${shellQuote(command)}`,
    `STYLE=${shellQuote(state.style)}`,
    `WIDTH=${Math.round(state.width)}`,
    `WARN=${Math.round(state.warn)}`,
    `DANGER=${Math.round(state.danger)}`,
    `COLORS=${state.colors ? 1 : 0}`,
    ''
  ].join('\n'), 'utf8');
}

function copyIfChanged(from: string, to: string): void {
  const next = fs.readFileSync(from);
  let current: Buffer | undefined;
  try { current = fs.readFileSync(to); } catch { /* not there yet */ }
  if (!current || !current.equals(next)) { fs.writeFileSync(to, next); }
}

/**
 * Points Claude Code's statusLine at the meter script, keeping whatever status
 * line was there as `previous`: the script runs it first with the same input.
 * Safe to call repeatedly; it writes settings.json only when something changed.
 */
export function install(claudeDir: string, sourceDir: string, options: RowOptions): string {
  const settings = readSettings(path.join(claudeDir, 'settings.json'));
  const dir = path.join(claudeDir, DIR);
  fs.mkdirSync(dir, { recursive: true });
  const script = path.join(dir, SCRIPT);
  copyIfChanged(path.join(sourceDir, SCRIPT), script);

  const current = settings.data[KEY];
  const ours = isOurs(current);
  const saved = readState(dir);
  const span = findTopLevel(settings.raw, KEY);
  const previous = ours
    ? saved?.previous ?? null
    : (current && typeof current === 'object' && !Array.isArray(current) ? current as Record<string, unknown> : null);
  const previousText = ours ? saved?.previousText ?? null : (span ? settings.raw.slice(span.valueStart, span.valueEnd) : null);
  writeState(dir, {
    ...options,
    style: terminalStyle(options.style),
    previous,
    previousText,
    shell: process.platform === 'win32' ? findGitBash() : null
  });

  const wanted: Record<string, unknown> = { type: 'command', command: commandFor(script) };
  for (const key of CARRIED) {
    if (previous && previous[key] !== undefined) { wanted[key] = previous[key]; }
  }
  if (wanted.refreshInterval === undefined) { wanted.refreshInterval = DEFAULT_REFRESH_SECONDS; }

  if (ours && JSON.stringify(current) === JSON.stringify(wanted)) { return 'on'; }
  writeSettings(settings, withStatusLine(settings.raw, valueText(wanted, settings.raw)));
  if (ours) { return 'on (updated)'; }
  return previous ? 'on, below the status line that was already set' : 'on';
}

/**
 * Puts back the status line that was there before, or none. Leaves a status
 * line that is not the meter's alone: something else replaced it since.
 */
export function remove(claudeDir: string): string {
  const file = path.join(claudeDir, 'settings.json');
  const dir = path.join(claudeDir, DIR);
  if (!fs.existsSync(file) && !fs.existsSync(dir)) { return 'off'; }
  const settings = readSettings(file);
  let result = 'off';
  let raw = settings.raw;
  if (isOurs(settings.data[KEY])) {
    const saved = readState(dir);
    const text = saved?.previousText ?? (saved?.previous ? valueText(saved.previous, raw) : null);
    raw = withStatusLine(raw, text);
    writeSettings(settings, raw);
    result = text ? 'off, previous status line restored' : 'off, status line removed';
  }
  // Keep the files while anything still points at them.
  if (!/claude-code-meter[\\/]+statusline\./.test(raw)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return result;
}

export function defaultClaudeDir(): string {
  return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
}
