import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  descendants, findTranscript, idleSince, isAlive, isFreshFromClear, isTerminalSession, listProcesses,
  quoteArg, readSessionFiles, relaunchArgs, sameProcess, shellsIn, splitCommandLine
} from './sessions';
import type { Proc, SessionFile } from './sessions';

export interface UnloadConfig {
  enabled: boolean;
  idleMinutes: number;
  restartAfterClear: boolean;
}

/** A Claude Code process running directly in one of this window's terminals. */
interface Tracked {
  pid: number;
  terminal: vscode.Terminal;
  sessionId: string;
  /** Flags to relaunch with, minus any that pick a conversation. */
  args: string[];
  /** While set, the session id just changed and may be a fresh `/clear`. */
  clearCheckUntil?: number;
  /** Skip the idle check until then, after it was blocked or failed. */
  holdUntil?: number;
  /** Last reason it was left running, so the log says it once. */
  lastBlock?: string;
}

/** Whether a session may be stopped now, and how much memory that frees. */
type TreeCheck =
  | { ok: true; mb: number }
  /** `retry`: only hooks or the status line are running; they end within seconds. */
  | { ok: false; retry: boolean; reason: string };

/** A terminal whose session was unloaded, waiting to be resumed. */
interface Parked {
  sessionId: string;
  args: string[];
  name: string;
}

const PARKED_KEY = 'claudeUsage.unloadedSessions';
const TICK_MS = 30_000;
const CLEAR_WINDOW_MS = 30_000;
const HOLD_MS = 2 * 60_000;
/** Claude Code exits on a second Ctrl+C only within a short window; 1.5 s apart was too slow. */
const CTRL_C_GAP_MS = 400;
const EXIT_WAIT_MS = 5_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Frees the memory Claude Code sessions hold, by ending their process while
 * the conversation stays on disk:
 * - a session idle past the timeout is exited, and resumed in the same
 *   terminal when that terminal is next focused;
 * - a session `/clear` just emptied is restarted fresh, because `/clear`
 *   keeps the old conversation inside the running process.
 * Only sessions running directly in this window's terminals are touched,
 * and only through the terminal (Ctrl+C), never by killing them.
 */
export class SessionUnloader implements vscode.Disposable {
  readonly log = vscode.window.createOutputChannel('Claude Usage: Sessions', { log: true });
  private tracked = new Map<number, Tracked>();
  /** Session pids that are not in this window's terminals. */
  private foreign = new Set<number>();
  private parked = new Map<vscode.Terminal, Parked>();
  private acting = new Set<number>();
  private resuming = new Set<vscode.Terminal>();
  private disposables: vscode.Disposable[] = [];
  private timer?: NodeJS.Timeout;
  private soon?: NodeJS.Timeout;
  private watcher?: fs.FSWatcher;
  private running = false;
  private again = false;

  constructor(private claudeDir: string, private cfg: UnloadConfig, private memento: vscode.Memento) {
    this.disposables.push(
      this.log,
      vscode.window.onDidChangeActiveTerminal((t) => void this.resume(t)),
      vscode.window.onDidChangeWindowState((s) => { if (s.focused) { void this.resume(vscode.window.activeTerminal); } }),
      vscode.window.onDidCloseTerminal((t) => { if (this.parked.delete(t)) { void this.saveParked(); } })
    );
    void this.restoreParked();
    this.start();
  }

  get supported(): boolean { return process.platform === 'win32'; }

  update(claudeDir: string, cfg: UnloadConfig): void {
    this.claudeDir = claudeDir;
    this.cfg = cfg;
    this.stop();
    this.start();
  }

  get debug(): string {
    if (!this.supported) { return 'not supported on this platform'; }
    if (!this.cfg.enabled) { return 'off'; }
    return `on · idle ${this.cfg.idleMinutes || 'never'} min · restart after /clear ${this.cfg.restartAfterClear} · ` +
      `${this.tracked.size} in this window's terminals · ${this.parked.size} unloaded`;
  }

  /** Unloads the session in the active terminal now, whatever its idle time. */
  async unloadActive(): Promise<string> {
    if (!this.supported) { return 'Unloading sessions works on Windows only for now.'; }
    const terminal = vscode.window.activeTerminal;
    if (!terminal) { return 'No terminal is active.'; }
    await this.pass();
    const t = [...this.tracked.values()].find((x) => x.terminal === terminal);
    if (!t) { return 'The active terminal is not running a Claude Code session directly.'; }
    for (let attempt = 0; attempt < 10; attempt++) {
      const s = this.readSession(t.pid);
      if (!s || s.status !== 'idle') { return 'The session is working. Unload it once it has finished.'; }
      const blocked = await this.unload(t, s, 'on request');
      if (!blocked) { return 'Unloaded. Focus the terminal again to resume it.'; }
      if (!blocked.retry) { return blocked.reason; }
      await sleep(1000);
    }
    return 'Claude Code kept running hooks; try again in a moment.';
  }

  dispose(): void {
    this.stop();
    for (const d of this.disposables) { d.dispose(); }
  }

  private start(): void {
    if (!this.cfg.enabled) { return; }
    if (!this.supported) {
      this.log.info('Unloading sessions works on Windows only for now; nothing will be unloaded.');
      return;
    }
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    try {
      // Claude Code rewrites its session file when the session id changes,
      // which is how a /clear is noticed within a second.
      this.watcher = fs.watch(this.sessionsDir, { persistent: false }, () => this.tickSoon(300));
    } catch (err) {
      this.log.warn(`Cannot watch ${this.sessionsDir}; /clear is noticed on the ${TICK_MS / 1000}s poll instead. ${err}`);
    }
    void this.tick();
  }

  private stop(): void {
    if (this.timer) { clearInterval(this.timer); this.timer = undefined; }
    if (this.soon) { clearTimeout(this.soon); this.soon = undefined; }
    this.watcher?.close();
    this.watcher = undefined;
    this.tracked.clear();
    this.foreign.clear();
  }

  private get sessionsDir(): string { return path.join(this.claudeDir, 'sessions'); }
  private get projectsDir(): string { return path.join(this.claudeDir, 'projects'); }

  private tickSoon(ms: number): void {
    if (this.soon || !this.timer) { return; }
    this.soon = setTimeout(() => { this.soon = undefined; void this.tick(); }, ms);
  }

  private async tick(): Promise<void> {
    if (this.running) { this.again = true; return; }
    this.running = true;
    try {
      await this.pass();
      await this.act();
    } catch (err) {
      this.log.error(`Session check failed: ${err}`);
    } finally {
      this.running = false;
      if (this.again) { this.again = false; void this.tick(); }
    }
  }

  /** Brings `tracked` up to date with the sessions running now. */
  private async pass(): Promise<void> {
    const sessions = readSessionFiles(this.sessionsDir).filter((s) => isTerminalSession(s) && isAlive(s.pid));
    const live = new Set(sessions.map((s) => s.pid));
    for (const pid of [...this.tracked.keys()]) { if (!live.has(pid)) { this.tracked.delete(pid); } }
    for (const pid of [...this.foreign]) { if (!live.has(pid)) { this.foreign.delete(pid); } }

    const unknown = sessions.filter((s) => !this.tracked.has(s.pid) && !this.foreign.has(s.pid));
    if (!unknown.length) { return; }
    const procs = await listProcesses();
    const shells = await this.terminalShells();
    for (const s of unknown) {
      const proc = procs.find((p) => p.pid === s.pid);
      if (!proc || !sameProcess(s, proc)) { continue; }
      const shell = procs.find((p) => p.pid === proc.ppid);
      const terminal = shells.get(proc.ppid);
      if (!terminal || !shell || shell.created > proc.created) { this.foreign.add(s.pid); continue; }
      this.tracked.set(s.pid, {
        pid: s.pid, terminal, sessionId: s.sessionId,
        args: relaunchArgs(splitCommandLine(proc.cmd).slice(1))
      });
      this.log.info(`Watching "${label(s)}" (pid ${s.pid}) in terminal "${terminal.name}".`);
    }
  }

  private async act(): Promise<void> {
    const now = Date.now();
    for (const t of [...this.tracked.values()]) {
      if (this.acting.has(t.pid)) { continue; }
      const s = this.readSession(t.pid);
      if (!s) { continue; }

      if (s.sessionId !== t.sessionId) {
        t.sessionId = s.sessionId;
        t.clearCheckUntil = this.cfg.restartAfterClear ? now + CLEAR_WINDOW_MS : undefined;
      }
      if (t.clearCheckUntil !== undefined) {
        if (now > t.clearCheckUntil) {
          t.clearCheckUntil = undefined;
        } else if (s.status === 'idle' && this.freshFromClear(s.sessionId)) {
          const blocked = await this.restartFresh(t, s);
          if (blocked?.retry) {
            // Its SessionStart hooks are still running; restart once they end.
            this.tickSoon(1000);
          } else {
            t.clearCheckUntil = undefined;
            if (blocked) { this.note(t, `Not restarted after /clear: ${blocked.reason}`); }
          }
          continue;
        } else {
          // The new transcript is written about a second after the session file.
          this.tickSoon(500);
        }
      }

      const since = idleSince(s);
      if (this.cfg.idleMinutes > 0 && since !== undefined && now - since >= this.cfg.idleMinutes * 60_000 &&
          (t.holdUntil ?? 0) <= now && !this.inUse(t.terminal)) {
        const blocked = await this.unload(t, s, `idle ${Math.round((now - since) / 60_000)} min`);
        if (blocked && !blocked.retry) {
          t.holdUntil = now + HOLD_MS;
          this.note(t, `Left "${label(s)}" running: ${blocked.reason}`);
        }
      }
    }
  }

  /** Undefined when it unloaded; otherwise why not. */
  private async unload(t: Tracked, s: SessionFile, reason: string): Promise<{ retry: boolean; reason: string } | undefined> {
    const check = await this.checkTree(t);
    if (!check.ok) { return check; }
    if (!(await this.exit(t, s))) { return { retry: false, reason: 'it did not exit on Ctrl+C.' }; }
    this.parked.set(t.terminal, { sessionId: s.sessionId, args: t.args, name: label(s) });
    await this.saveParked();
    this.log.info(`Unloaded "${label(s)}" (${reason}), freeing about ${check.mb} MB. It resumes when terminal "${t.terminal.name}" is focused.`);
    return undefined;
  }

  private async restartFresh(t: Tracked, s: SessionFile): Promise<{ retry: boolean; reason: string } | undefined> {
    const check = await this.checkTree(t);
    if (!check.ok) { return check; }
    if (!(await this.exit(t, s))) { return { retry: false, reason: 'it did not exit on Ctrl+C.' }; }
    await sleep(300);
    t.terminal.sendText(['claude', ...t.args].map(quoteArg).join(' '), true);
    this.log.info(`Restarted the process after /clear in terminal "${t.terminal.name}", freeing about ${check.mb} MB.`);
    return undefined;
  }

  private async checkTree(t: Tracked): Promise<TreeCheck> {
    const procs = await listProcesses();
    const root = procs.find((p) => p.pid === t.pid);
    if (!root) { return { ok: false, retry: false, reason: 'the process is gone.' }; }
    const tree = descendants(procs, root);
    const { running, starting } = shellsIn(tree);
    if (running.length) {
      const what = [...new Set(running.map((p) => p.name))].join(', ');
      return { ok: false, retry: false, reason: `it has commands running (${what}), such as a background task or dev server. Stop them first.` };
    }
    if (starting.length) { return { ok: false, retry: true, reason: 'hooks are running.' }; }
    return { ok: true, mb: Math.round([root, ...tree].reduce((sum, p: Proc) => sum + p.privateBytes, 0) / 2 ** 20) };
  }

  private note(t: Tracked, message: string): void {
    if (t.lastBlock === message) { return; }
    t.lastBlock = message;
    this.log.info(message);
  }

  /**
   * Asks Claude Code to exit the way a person would - two Ctrl+C in its
   * terminal - so its exit hooks run and the transcript is closed cleanly.
   * The first Ctrl+C also clears a typed but unsent prompt.
   */
  private async exit(t: Tracked, s: SessionFile): Promise<boolean> {
    const now = this.readSession(t.pid);
    if (!now || now.sessionId !== s.sessionId || now.status !== 'idle') { return false; }
    this.acting.add(t.pid);
    try {
      t.terminal.sendText('\x03', false);
      await sleep(CTRL_C_GAP_MS);
      t.terminal.sendText('\x03', false);
      for (let waited = 0; waited < EXIT_WAIT_MS; waited += 200) {
        await sleep(200);
        if (!isAlive(t.pid)) { this.tracked.delete(t.pid); return true; }
      }
      t.holdUntil = Date.now() + 10 * 60_000;
      return false;
    } finally {
      this.acting.delete(t.pid);
    }
  }

  private async resume(terminal: vscode.Terminal | undefined): Promise<void> {
    if (!terminal || !vscode.window.state.focused || this.resuming.has(terminal)) { return; }
    const parked = this.parked.get(terminal);
    if (!parked) { return; }
    this.resuming.add(terminal);
    try {
      this.parked.delete(terminal);
      await this.saveParked();
      // Only type into a shell that is waiting at its prompt.
      const shellPid = await terminal.processId;
      if (shellPid && this.supported) {
        const procs = await listProcesses();
        const shell = procs.find((p) => p.pid === shellPid);
        const busy = shell ? descendants(procs, shell).filter((p) => p.name !== 'conhost.exe') : [];
        if (busy.length) {
          this.log.info(`Did not resume "${parked.name}": terminal "${terminal.name}" is running ${busy[0].name}. ` +
            `Run claude --resume ${parked.sessionId} to resume it.`);
          return;
        }
      }
      // A session never used has no transcript, and `--resume` refuses it: start fresh.
      const resumable = !!findTranscript(this.projectsDir, parked.sessionId);
      const args = resumable ? [...parked.args, '--resume', parked.sessionId] : parked.args;
      terminal.sendText(['claude', ...args].map(quoteArg).join(' '), true);
      this.log.info(resumable
        ? `Resumed "${parked.name}" in terminal "${terminal.name}".`
        : `Started a new session in terminal "${terminal.name}": "${parked.name}" was never used, so there was nothing to resume.`);
    } catch (err) {
      this.log.error(`Resume failed: ${err}`);
    } finally {
      this.resuming.delete(terminal);
    }
  }

  /** The person is looking at this terminal right now. */
  private inUse(terminal: vscode.Terminal): boolean {
    return vscode.window.state.focused && vscode.window.activeTerminal === terminal;
  }

  private freshFromClear(sessionId: string): boolean {
    const file = findTranscript(this.projectsDir, sessionId);
    if (!file) { return false; }
    try { return isFreshFromClear(fs.readFileSync(file, 'utf8')); } catch { return false; }
  }

  private readSession(pid: number): SessionFile | undefined {
    try {
      return JSON.parse(fs.readFileSync(path.join(this.sessionsDir, `${pid}.json`), 'utf8')) as SessionFile;
    } catch {
      return undefined;
    }
  }

  private async terminalShells(): Promise<Map<number, vscode.Terminal>> {
    const map = new Map<number, vscode.Terminal>();
    for (const t of vscode.window.terminals) {
      const pid = await t.processId;
      if (pid) { map.set(pid, t); }
    }
    return map;
  }

  // Parked terminals survive a window reload: the terminals come back with the same shell.
  private async saveParked(): Promise<void> {
    const rows: Array<Parked & { shellPid: number }> = [];
    for (const [terminal, p] of this.parked) {
      const shellPid = await terminal.processId;
      if (shellPid) { rows.push({ ...p, shellPid }); }
    }
    await this.memento.update(PARKED_KEY, rows);
  }

  private async restoreParked(): Promise<void> {
    const rows = this.memento.get<Array<Parked & { shellPid: number }>>(PARKED_KEY) ?? [];
    if (!rows.length) { return; }
    const shells = await this.terminalShells();
    for (const { shellPid, ...p } of rows) {
      const terminal = shells.get(shellPid);
      if (terminal) { this.parked.set(terminal, p); }
    }
    await this.saveParked();
    void this.resume(vscode.window.activeTerminal);
  }
}

function label(s: SessionFile): string {
  return s.name || s.sessionId.slice(0, 8);
}
