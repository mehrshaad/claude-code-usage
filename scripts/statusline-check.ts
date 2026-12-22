// Checks for the Claude Code status line installer, against scratch copies of a settings file.
// Run: npx -y tsx scripts/statusline-check.ts <settings.json to copy> <scratch dir>
import * as assert from 'assert';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { commandFor, findTopLevel, install, isOurs, remove, withStatusLine, writeLive } from '../src/claudeStatusLine';

const [source, scratch] = process.argv.slice(2);
const media = path.join(__dirname, '..', 'media', 'claude-statusline');
const opts = { style: 'halfblocks', width: 10, warn: 60, danger: 85, colors: false };
let n = 0;
const ok = (name: string) => { n++; console.log('ok', name); };
const fresh = (name: string, content?: string) => {
  const dir = path.join(scratch, `${name}-${Date.now()}`);
  fs.mkdirSync(dir, { recursive: true });
  if (content !== undefined) { fs.writeFileSync(path.join(dir, 'settings.json'), content); }
  return dir;
};
const read = (dir: string) => fs.readFileSync(path.join(dir, 'settings.json'), 'utf8');
const json = (dir: string) => JSON.parse(read(dir));

// 1. an existing status line is kept as previous, everything else untouched
const original = fs.readFileSync(source, 'utf8');
const a = fresh('existing', original);
const before = JSON.parse(original);
assert.strictEqual(install(a, media, opts), 'on, below the status line that was already set');
const after = json(a);
assert.ok(isOurs(after.statusLine));
assert.strictEqual(after.statusLine.refreshInterval, 30);
const { statusLine: _x, ...restAfter } = after; const { statusLine: prevLine, ...restBefore } = before;
assert.deepStrictEqual(restAfter, restBefore); ok('other settings untouched');
assert.deepStrictEqual(Object.keys(after), Object.keys(before)); ok('key order kept');
const state = JSON.parse(fs.readFileSync(path.join(a, 'claude-code-meter', 'state.json'), 'utf8'));
assert.deepStrictEqual(state.previous, prevLine); ok('previous status line saved');
assert.strictEqual(/\n(\s+)"/.exec(read(a))?.[1], /\n(\s+)"/.exec(original)?.[1]); ok('indentation kept');
{
  const o = findTopLevel(original, 'statusLine')!; const t = read(a); const n2 = findTopLevel(t, 'statusLine')!;
  assert.strictEqual(t.slice(0, n2.valueStart), original.slice(0, o.valueStart));
  assert.strictEqual(t.slice(n2.valueEnd), original.slice(o.valueEnd)); ok('every byte outside statusLine unchanged');
}

// 2. idempotent: a second run writes nothing
const stamp = fs.statSync(path.join(a, 'settings.json')).mtimeMs; const text = read(a);
assert.strictEqual(install(a, media, opts), 'on');
assert.strictEqual(read(a), text); assert.strictEqual(fs.statSync(path.join(a, 'settings.json')).mtimeMs, stamp); ok('second install writes nothing');

// 3. remove restores the file exactly
assert.strictEqual(remove(a), 'off, previous status line restored');
assert.strictEqual(read(a), original); ok('remove restores the original bytes');
assert.ok(!fs.existsSync(path.join(a, 'claude-code-meter'))); ok('script folder removed');

// 4. no status line before: removed again on remove
const b = fresh('none', JSON.stringify({ model: 'opus', theme: 'dark' }, null, 2) + '\n');
const bOrig = read(b);
assert.strictEqual(install(b, media, opts), 'on');
assert.strictEqual(remove(b), 'off, status line removed');
assert.strictEqual(read(b), bOrig); ok('no previous: key removed, file as before');

// 5. unparseable settings are never written
const bad = '{ "model": "opus", // comment\n}';
const c = fresh('bad', bad);
assert.throws(() => install(c, media, opts)); assert.strictEqual(read(c), bad); ok('unparseable settings left alone');

// 6. something else replaced the meter: remove leaves it alone
const d = fresh('replaced', original);
install(d, media, opts);
const other = { ...json(d), statusLine: { type: 'command', command: 'echo mine' } };
fs.writeFileSync(path.join(d, 'settings.json'), JSON.stringify(other, null, 2));
assert.strictEqual(remove(d), 'off');
assert.strictEqual(json(d).statusLine.command, 'echo mine'); ok('a status line that replaced the meter is left alone');
// and installing again wraps the new one
install(d, media, opts);
assert.strictEqual(JSON.parse(fs.readFileSync(path.join(d, 'claude-code-meter', 'state.json'), 'utf8')).previous.command, 'echo mine'); ok('reinstall wraps the replacement');

// 7. the uninstall hook restores, run as VS Code runs it
const e = fresh('uninstall', original);
install(e, media, opts);
cp.execFileSync(process.execPath, [path.join(__dirname, '..', 'out', 'uninstall.js')], { env: { ...process.env, CLAUDE_CONFIG_DIR: e } });
assert.strictEqual(read(e), original); ok('uninstall hook restores the original');

// 8. carried settings
const f = fresh('carried', JSON.stringify({ statusLine: { type: 'command', command: 'x', padding: 2, refreshInterval: 5 } }));
install(f, media, opts);
assert.strictEqual(json(f).statusLine.padding, 2); assert.strictEqual(json(f).statusLine.refreshInterval, 5); ok('padding and refreshInterval carried over');

assert.ok(commandFor('C:\\Users\\a b\\.claude\\claude-code-meter\\statusline.ps1', 'win32').includes('"C:/Users/a b/.claude/claude-code-meter/statusline.ps1"')); ok('windows command quotes a spaced path');
assert.strictEqual(commandFor("/home/o'neil/.claude/claude-code-meter/statusline.sh", 'linux'), `sh '/home/o'\\''neil/.claude/claude-code-meter/statusline.sh'`); ok('sh command quotes a quote');
// 9. text edits are exact inverses, in every shape a settings file takes
const shapes: Record<string, string> = {
  empty: '{}', emptyNl: '{\n}\n', one: '{\n  "model": "opus"\n}\n', crlf: '{\r\n  "a": 1,\r\n  "b": "x\\u0026y"\r\n}',
  tabs: '{\n\t"a": [1, {"statusLine": 2}],\n\t"b": "}"\n}', bom: '\uFEFF{\n  "a": 1\n}\n'
};
for (const [name, raw] of Object.entries(shapes)) {
  const added = withStatusLine(raw, '{"type": "command", "command": "x"}');
  const parsed = JSON.parse(added.replace(/^\uFEFF/, ''));
  assert.strictEqual(parsed.statusLine.command, 'x', name);
  assert.strictEqual(withStatusLine(added, null), raw, name);
}
ok('insert then delete gives the original back (6 file shapes)');
const middle = '{\n  "a": 1,\n  "statusLine": {"type": "command", "command": "y"},\n  "b": 2\n}\n';
const del = withStatusLine(middle, null); assert.deepStrictEqual(JSON.parse(del), { a: 1, b: 2 }); assert.strictEqual(del, '{\n  "a": 1,\n  "b": 2\n}\n');
ok('a statusLine between other keys deletes cleanly');
const nested = '{"a": {"statusLine": 1}, "statusLine": {"command": "z"}}';
assert.strictEqual(JSON.parse(withStatusLine(nested, '5')).a.statusLine, 1); assert.strictEqual(JSON.parse(withStatusLine(nested, '5')).statusLine, 5);
ok('a nested statusLine key is never touched');

{
  const lv = fresh('live', '{}');
  const meter = path.join(lv, 'claude-code-meter');
  const reading = (at: number, u: number) => ({ fiveHour: { utilization: u, resetsAt: 1_900_000_000_000 }, sevenDay: undefined, fetchedAt: at });
  writeLive(lv, reading(1_800_000_000_000, 50));
  assert.ok(!fs.existsSync(meter)); ok('no live reading is written while the meter is not installed');
  install(lv, media, opts);
  writeLive(lv, reading(1_800_000_000_000, 50));
  const live = JSON.parse(fs.readFileSync(path.join(meter, 'live.json'), 'utf8'));
  assert.deepStrictEqual(live, { fetched_at: 1_800_000_000, five_hour: { used_percentage: 50, resets_at: 1_900_000_000 }, seven_day: null });
  assert.ok(fs.readFileSync(path.join(meter, 'live.env'), 'utf8').includes('LIVE_5H=50\nLIVE_5H_RESET=1900000000\nLIVE_WEEK=\n'));
  ok('the live reading is written in seconds, as Claude Code passes them');
  writeLive(lv, reading(1_799_999_000_000, 40));
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(meter, 'live.json'), 'utf8')).five_hour.used_percentage, 50);
  ok('an older reading from another window does not replace a newer one');
  writeLive(lv, undefined);
  assert.ok(!fs.existsSync(path.join(meter, 'live.json')) && !fs.existsSync(path.join(meter, 'live.env'))); ok('no reading removes the live files');
  writeLive(lv, reading(1_800_000_000_000, 50)); remove(lv);
  assert.ok(!fs.existsSync(meter)); assert.strictEqual(read(lv), '{}'); ok('remove takes the live files with the folder');
}

console.log(`all ${n} passed`);
