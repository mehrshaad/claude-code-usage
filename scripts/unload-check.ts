// Checks the pure parts of session unloading. Run: npx tsx scripts/unload-check.ts [transcript.jsonl ...]
import * as fs from 'fs';
import { isFreshFromClear, relaunchArgs, splitCommandLine, quoteArg, shellsIn } from '../src/sessions';
import type { Proc } from '../src/sessions';

let failed = 0;
const eq = (label: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) { failed++; }
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : `\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`}`);
};

// Command lines as Win32_Process reports them
eq('split plain', splitCommandLine('"C:\\Users\\x\\.local\\bin\\claude.exe" --resume'), ['C:\\Users\\x\\.local\\bin\\claude.exe', '--resume']);
eq('split quoted value', splitCommandLine('claude.exe --append-system-prompt "be brief" --model haiku'), ['claude.exe', '--append-system-prompt', 'be brief', '--model', 'haiku']);
eq('split escaped quote', splitCommandLine('a.exe "say \\"hi\\""'), ['a.exe', 'say "hi"']);
eq('split trailing backslash', splitCommandLine('a.exe "C:\\dir\\\\" x'), ['a.exe', 'C:\\dir\\', 'x']);
eq('split empty arg', splitCommandLine('a.exe "" x'), ['a.exe', '', 'x']);

// Relaunch flags
eq('bare resume dropped', relaunchArgs(['--resume']), []);
eq('resume id dropped', relaunchArgs(['-r', 'e6c1e56f-25db-414c-9912-68dac5a4d061', '--model', 'opus']), ['--model', 'opus']);
eq('continue dropped', relaunchArgs(['-c', '--dangerously-skip-permissions']), ['--dangerously-skip-permissions']);
eq('positional prompt dropped', relaunchArgs(['--model', 'haiku', 'fix the tests']), ['--model', 'haiku']);
eq('equals form kept', relaunchArgs(['--model=opus', '--resume=abc']), ['--model=opus']);
eq('variadic kept', relaunchArgs(['--add-dir', 'a', 'b', '--verbose']), ['--add-dir', 'a', 'b', '--verbose']);
eq('session-id dropped', relaunchArgs(['--session-id', 'x', '--fork-session', '--effort', 'high']), ['--effort', 'high']);
eq('optional debug value kept', relaunchArgs(['--debug', 'api', 'prompt?']), ['--debug', 'api']);
eq('name dropped', relaunchArgs(['-n', 'my session', '--chrome']), ['--chrome']);

// Quoting
eq('quote plain', ['claude', '--model', 'haiku', '--resume', 'e6c1e56f-25db'].map(quoteArg).join(' '), 'claude --model haiku --resume e6c1e56f-25db');
eq('quote spaces', quoteArg('be brief'), '"be brief"');

// /clear detection
const line = (o: object) => JSON.stringify(o);
const caveat = line({ type: 'user', isMeta: true, message: { content: '<local-command-caveat>...' } });
const clear = line({ type: 'user', message: { content: '<command-name>/clear</command-name>\n<command-message>clear</command-message>' } });
const prompt = line({ type: 'user', message: { content: 'hello' } });
const answer = line({ type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }] } });
const attach = line({ type: 'attachment' });
eq('fresh after /clear', isFreshFromClear([attach, caveat, clear, attach].join('\n')), true);
eq('prompt typed after /clear', isFreshFromClear([caveat, clear, prompt].join('\n')), false);
eq('answered after /clear', isFreshFromClear([caveat, clear, answer].join('\n')), false);
eq('normal session', isFreshFromClear([attach, prompt, answer].join('\n')), false);
eq('resumed session', isFreshFromClear([prompt, answer, caveat, line({ type: 'user', message: { content: '<command-name>/resume</command-name>' } })].join('\n')), false);
eq('empty', isFreshFromClear(''), false);

// Hooks (young shells) vs running commands (old shells)
const now = Date.UTC(2026, 11, 19, 9, 0, 0);
const ft = (msAgo: number) => (now - msAgo + 11_644_473_600_000) * 10_000;
const proc = (name: string, msAgo: number): Proc => ({ pid: 1, ppid: 0, name, cmd: '', created: ft(msAgo), privateBytes: 0 });
const r = shellsIn([proc('bash.exe', 2_000), proc('pwsh.exe', 600_000), proc('node.exe', 600_000), proc('cmd.exe', 600_000)], now);
eq('hook shell is starting', r.starting.map((p) => p.name), ['bash.exe']);
eq('long shell is running', r.running.map((p) => p.name), ['pwsh.exe']);

// Real transcripts passed on the command line: name.jsonl=expected
for (const arg of process.argv.slice(2)) {
  const [file, want] = arg.split('=');
  eq(`real transcript ${file.slice(-44)}`, isFreshFromClear(fs.readFileSync(file, 'utf8')), want === 'true');
}

console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
