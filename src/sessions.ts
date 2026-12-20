import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

/**
 * What Claude Code writes to `<claudeDir>/sessions/<pid>.json` while a process
 * runs. Undocumented: every field is optional and checked before use.
 */
export interface SessionFile {
  pid: number;
  sessionId: string;
  cwd?: string;
  name?: string;
  kind?: string;
  entrypoint?: string;
  status?: string;
  statusUpdatedAt?: number;
  updatedAt?: number;
  /** Process creation time as a Windows FILETIME, in a string. */
  procStart?: string;
}

export interface Proc {
  pid: number;
  ppid: number;
  name: string;
  cmd: string;
  /** Creation time, FILETIME (100 ns ticks). */
  created: number;
  privateBytes: number;
}

export function readSessionFiles(dir: string): SessionFile[] {
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out: SessionFile[] = [];
  for (const name of names) {
    if (!/^\d+\.json$/.test(name)) { continue; }
    try {
      const s = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as SessionFile;
      if (typeof s.pid === 'number' && typeof s.sessionId === 'string') { out.push(s); }
    } catch { /* being rewritten; the next pass reads it */ }
  }
  return out;
}

/** A session a person typed into a terminal - not an SDK worker, not the desktop app. */
export function isTerminalSession(s: SessionFile): boolean {
  return s.kind === 'interactive' && s.entrypoint === 'cli';
}

export function idleSince(s: SessionFile): number | undefined {
  return s.status === 'idle' ? s.statusUpdatedAt ?? s.updatedAt : undefined;
}

/** Same process as the one that wrote the session file, not a reused pid. */
export function sameProcess(s: SessionFile, p: Proc): boolean {
  if (!s.procStart) { return true; }
  // CIM rounds creation time to the microsecond; allow a millisecond.
  return Math.abs(Number(s.procStart) - p.created) < 10_000;
}

export function findTranscript(projectsDir: string, sessionId: string): string | undefined {
  let dirs: string[];
  try { dirs = fs.readdirSync(projectsDir); } catch { return undefined; }
  for (const d of dirs) {
    const file = path.join(projectsDir, d, `${sessionId}.jsonl`);
    if (fs.existsSync(file)) { return file; }
  }
  return undefined;
}

/**
 * True when the transcript is a session `/clear` (or its aliases `/new`,
 * `/reset`, which are logged as `/clear`) just opened: the command is
 * recorded and nothing has been typed or answered since. A session reached
 * with `/resume` has its earlier assistant replies, so it never matches.
 */
export function isFreshFromClear(transcript: string): boolean {
  let cleared = false;
  for (const line of transcript.split('\n')) {
    if (!line) { continue; }
    let entry: { type?: string; isMeta?: boolean; message?: { content?: unknown } };
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry.type === 'assistant') { return false; }
    if (entry.type !== 'user' || entry.isMeta) { continue; }
    const content = entry.message?.content;
    if (typeof content === 'string' && content.includes('<command-name>/clear</command-name>')) {
      cleared = true;
    } else if (cleared) {
      // A prompt (or another command) after the /clear: the session is in use.
      return false;
    }
  }
  return cleared;
}

/** Splits a Windows command line the way the C runtime does, for the common cases. */
export function splitCommandLine(cmd: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  let started = false;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (ch === '\\') {
      let n = 0;
      while (cmd[i + n] === '\\') { n++; }
      if (cmd[i + n] === '"') {
        cur += '\\'.repeat(Math.floor(n / 2));
        if (n % 2) { cur += '"'; i += n; } else { i += n - 1; }
      } else {
        cur += '\\'.repeat(n);
        i += n - 1;
      }
      started = true;
    } else if (ch === '"') {
      quoted = !quoted;
      started = true;
    } else if ((ch === ' ' || ch === '\t') && !quoted) {
      if (started) { out.push(cur); cur = ''; started = false; }
    } else {
      cur += ch;
      started = true;
    }
  }
  if (started) { out.push(cur); }
  return out;
}

// From `claude --help`. Anything not listed is taken as a switch with no value.
const TAKES_VALUE = new Set([
  '--agent', '--agents', '--append-system-prompt', '--append-system-prompt-file', '--autocompact',
  '--debug-file', '--effort', '--fallback-model', '--input-format', '--json-schema', '--max-budget-usd',
  '--model', '--output-format', '--permission-mode', '--permission-prompts', '--permission-prompt-tool',
  '--plugin-dir', '--plugin-url', '--remote-control-session-name-prefix', '--setting-sources', '--settings',
  '--system-prompt', '--system-prompt-file', '--system-prompt-snapshot', '--session-id', '--name', '-n',
  '--environment'
]);
const OPTIONAL_VALUE = new Set([
  '--resume', '-r', '--debug', '-d', '--cloud', '--from-pr', '--prompt-suggestions', '--remote-control',
  '--teleport', '--worktree', '-w'
]);
const VARIADIC = new Set([
  '--add-dir', '--allowedTools', '--allowed-tools', '--disallowedTools', '--disallowed-tools', '--mcp-config',
  '--tools', '--betas', '--file'
]);
/** Flags that pick or name a conversation: a relaunch decides those itself. */
const DROP = new Set([
  '--resume', '-r', '--continue', '-c', '--session-id', '--fork-session', '--from-pr', '--teleport',
  '--name', '-n', '--print', '-p'
]);

/**
 * The flags a session was started with, minus the ones that choose which
 * conversation to open, and minus a positional prompt - so relaunching does
 * not re-send the prompt the session was started with.
 */
export function relaunchArgs(argv: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('-')) { continue; }
    const flag = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg;
    const group = [arg];
    if (!arg.includes('=')) {
      if (VARIADIC.has(flag)) {
        while (i + 1 < argv.length && !argv[i + 1].startsWith('-')) { group.push(argv[++i]); }
      } else if (TAKES_VALUE.has(flag) && i + 1 < argv.length) {
        group.push(argv[++i]);
      } else if (OPTIONAL_VALUE.has(flag) && i + 1 < argv.length && !argv[i + 1].startsWith('-')) {
        group.push(argv[++i]);
      }
    }
    if (!DROP.has(flag)) { out.push(...group); }
  }
  return out;
}

/** Quotes for any shell a VS Code terminal runs: pwsh, cmd, bash. */
export function quoteArg(arg: string): string {
  return /^[\w@%+=:,./\\-]+$/.test(arg) ? arg : `"${arg.replace(/"/g, '\\"')}"`;
}

/** Every process, with parent and creation time. Windows only. */
export function listProcesses(): Promise<Proc[]> {
  const script =
    "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine,PrivatePageCount," +
    "@{n='Created';e={$_.CreationDate.ToFileTimeUtc()}} | ConvertTo-Json -Compress";
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout: 30_000 }, (err, stdout) => {
        if (err) { reject(err); return; }
        try {
          const rows = JSON.parse(stdout) as Array<Record<string, unknown>>;
          resolve(rows.map((r) => ({
            pid: Number(r.ProcessId),
            ppid: Number(r.ParentProcessId),
            name: String(r.Name ?? '').toLowerCase(),
            cmd: String(r.CommandLine ?? ''),
            created: Number(r.Created ?? 0),
            privateBytes: Number(r.PrivatePageCount ?? 0)
          })));
        } catch (e) { reject(e); }
      });
  });
}

/** Descendants of `root`, skipping children whose parent pid was reused. */
export function descendants(procs: Proc[], root: Proc): Proc[] {
  const byParent = new Map<number, Proc[]>();
  for (const p of procs) {
    const list = byParent.get(p.ppid);
    if (list) { list.push(p); } else { byParent.set(p.ppid, [p]); }
  }
  const out: Proc[] = [];
  const walk = (parent: Proc) => {
    for (const child of byParent.get(parent.pid) ?? []) {
      if (child.created < parent.created || child.pid === parent.pid) { continue; }
      out.push(child);
      walk(child);
    }
  };
  walk(root);
  return out;
}

/**
 * Claude Code runs its Bash and PowerShell tools - background ones included,
 * such as a dev server - in these shells. MCP servers start through `cmd /c`
 * or directly, so they do not count. Hooks and the status line run in the
 * same shells but end within a few seconds, so a shell younger than
 * `SETTLED_MS` is reported as `starting`, not as a running command.
 */
const SHELLS = new Set(['bash.exe', 'sh.exe', 'zsh.exe', 'pwsh.exe', 'powershell.exe']);
const SETTLED_MS = 30_000;
const FILETIME_UNIX_EPOCH_MS = 11_644_473_600_000;

export function shellsIn(tree: Proc[], now = Date.now()): { running: Proc[]; starting: Proc[] } {
  const running: Proc[] = [];
  const starting: Proc[] = [];
  for (const p of tree) {
    if (!SHELLS.has(p.name)) { continue; }
    const startedMs = p.created / 10_000 - FILETIME_UNIX_EPOCH_MS;
    (now - startedMs >= SETTLED_MS ? running : starting).push(p);
  }
  return { running, starting };
}

export function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}
