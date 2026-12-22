import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, readFile, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { FeedRunner, feedEnv, listFeeds } from './feeds.mjs';
import { makeTeam } from './fixture.mjs';

/** A runner on a clock the test moves. */
function runnerFor(team, options = {}) {
	const clock = { at: Date.now() };
	const runner = new FeedRunner({ ...team, now: () => clock.at, ...options });
	const run = async (name, opts) => {
		await runner.read('Ada', name, opts);
		await runner.settle('Ada', name);
		return runner.read('Ada', name);
	};
	return { clock, runner, run };
}

/** Wait for the killed to be gone; what's left after two seconds was missed. */
async function survivors(text) {
	for (let i = 0; i < 40 && (await processesWith(text)).length > 0; i++) await sleep(50);
	return processesWith(text);
}

/** Live processes whose command line mentions `text`. */
async function processesWith(text) {
	const found = [];
	for (const pid of (await readdir('/proc')).filter((p) => /^\d+$/.test(p) && Number(p) !== process.pid)) {
		const cmd = await readFile(`/proc/${pid}/cmdline`, 'utf-8').catch(() => '');
		if (cmd.includes(text)) found.push(pid);
	}
	return found;
}

test('a script runs in the repo, as the member, with the chat environment', async (t) => {
	const team = await makeTeam(t);
	const print = `console.log(JSON.stringify({ cwd: process.cwd(), me: process.env.TEAMOS_MEMBER_NAME, team: process.env.TEAMOS_TEAM_DIR, extra: process.env.EXTRA, unset: process.env.UNRESOLVED ?? null, author: process.env.GIT_AUTHOR_NAME ?? null }))`;
	await team.dash('feeds/env.mjs', print);
	await team.dash('feeds/shell.sh', 'echo "[1, 2]"');
	await team.dash('feeds/snake.py', 'import json\nprint(json.dumps({"ok": True}))');
	const config = { chat: { env: { EXTRA: 'from chat.env', UNRESOLVED: '$NOPE' } } };
	const { run } = runnerFor(team, { config });
	const { value, error, kind } = await run('env');
	assert.equal(error, null);
	assert.equal(kind, 'script');
	assert.deepEqual(value, { cwd: team.repoRoot, me: 'Ada', team: team.teamDir, extra: 'from chat.env', unset: null, author: feedEnv(team.teamDir, 'Ada', config).GIT_AUTHOR_NAME ?? null });
	assert.deepEqual((await run('shell')).value, [1, 2]);
	assert.deepEqual((await run('snake')).value, { ok: true });
});

test('one run at a time, only when due, again when edited or forced', async (t) => {
	const team = await makeTeam(t);
	const count = join(team.repoRoot, 'count');
	const script = `# refresh: 120\nprintf x >> ${count}\nsleep 0.2\nwc -c < ${count}`;
	const file = await team.dash('feeds/n.sh', script);
	const { clock, runner, run } = runnerFor(team);
	const first = await Promise.all([1, 2, 3].map(() => runner.read('Ada', 'n')));
	assert.ok(first.every((f) => f.pending && f.value === undefined));
	assert.equal(first[0].refresh, 120);
	assert.equal((await run('n')).value, 1);
	clock.at += 119_000;
	assert.equal((await run('n')).value, 1);
	clock.at += 2000;
	assert.equal((await run('n')).value, 2);
	assert.equal((await run('n', { force: true })).value, 2, 'a force straight after a run reuses it');
	clock.at += 5000;
	assert.equal((await run('n', { force: true })).value, 3);
	await writeFile(file, `${script}\n# edited`);
	await utimes(file, new Date(), new Date(Date.now() + 5000));
	assert.equal((await run('n')).value, 4);
});

test('a failure keeps the last good value, says so, and goes stale', async (t) => {
	const team = await makeTeam(t);
	const flag = join(team.repoRoot, 'fail');
	await team.dash('feeds/f.sh', `[ -e ${flag} ] && { echo "no route to host" >&2; exit 3; }\necho 7`);
	const { clock, run } = runnerFor(team);
	const good = await run('f');
	assert.equal(good.value, 7);
	await writeFile(flag, '');
	clock.at += 61_000;
	const bad = await run('f');
	assert.equal(bad.value, 7);
	assert.equal(bad.asOf, good.asOf);
	assert.equal(bad.error, 'exited with code 3: no route to host');
	assert.equal(bad.stale, false);
	clock.at += 125_000;
	assert.equal((await run('f')).stale, true);
	await rm(flag);
	clock.at += 61_000;
	const back = await run('f');
	assert.deepEqual([back.error, back.stale], [null, false]);
});

test('bad output is an error, and is not quoted back', async (t) => {
	const team = await makeTeam(t);
	await team.dash('feeds/bad.sh', 'echo "hunter2hunter2 {"');
	await team.dash('feeds/none.sh', 'true');
	const { run } = runnerFor(team);
	assert.equal((await run('bad')).error, "printed something that isn't valid JSON");
	assert.match((await run('none')).error, /printed nothing/);
});

test('secrets from the environment are blanked, in errors and in output', async (t) => {
	const team = await makeTeam(t);
	await team.dash('feeds/err.sh', 'echo "denied for $FAKE_API_TOKEN" >&2; exit 1');
	await team.dash('feeds/out.sh', 'printf \'{"t":"%s"}\' "$FAKE_API_TOKEN"');
	const { run } = runnerFor(team, { config: { chat: { env: { FAKE_API_TOKEN: 'abcdef-0123456789' } } } });
	assert.equal((await run('err')).error, 'exited with code 1: denied for [redacted]');
	assert.deepEqual((await run('out')).value, { t: '[redacted]' });
});

test('a script that hangs is stopped with everything it started', { skip: process.platform !== 'linux' }, async (t) => {
	const team = await makeTeam(t);
	// Ignores SIGTERM, forks children and grandchildren, and one that leaves the group.
	await team.dash('feeds/hang.sh', `trap '' TERM INT HUP
sleep 7301 &
(sleep 7301 & sleep 7301) &
setsid sleep 7301 &
setsid bash -c 'sleep 7301; true' >/dev/null 2>&1 </dev/null &
sleep 7301`);
	const { run } = runnerFor(team, { timeoutMs: 600 });
	const started = Date.now();
	const out = await run('hang');
	assert.match(out.error, /longer than 0.6s and was stopped/);
	assert.ok(Date.now() - started < 5000);
	assert.deepEqual(await survivors('7301'), []);
});

test('a script that exits but leaves children behind leaves none', { skip: process.platform !== 'linux' }, async (t) => {
	const team = await makeTeam(t);
	await team.dash('feeds/fork.sh', 'sleep 7302 &\nsetsid sleep 7302 &\nsleep 0.1\necho \'{"ok":1}\'');
	const { run } = runnerFor(team);
	const started = Date.now();
	assert.deepEqual((await run('fork')).value, { ok: 1 });
	assert.ok(Date.now() - started < 5000, 'a held pipe must not hold the feed');
	assert.deepEqual(await survivors('7302'), []);
});

test('a script that forks without end is stopped', { skip: process.platform !== 'linux' }, async (t) => {
	const team = await makeTeam(t);
	// Bounded, so that a failure of this test isn't a failure of the machine.
	await team.dash('feeds/bomb.sh', 'for i in $(seq 150); do (sleep 7303 & sleep 7303) & done\nwait');
	const { run } = runnerFor(team, { timeoutMs: 1500 });
	assert.match((await run('bomb')).error, /was stopped/);
	assert.deepEqual(await survivors('7303'), []);
});

test('a running script ends with the dashboard, however that is stopped', { skip: process.platform !== 'linux' }, async (t) => {
	const team = await makeTeam(t);
	await team.dash('feeds/long.sh', 'sleep 7304 &\nsleep 7304');
	const code = `
		const { runScript } = await import(${JSON.stringify(new URL('./feeds.mjs', import.meta.url).href)});
		if (process.argv[2]) process.on('SIGTERM', () => setTimeout(() => process.exit(), 50));
		runScript({ ext: '.sh', path: process.argv[1], cwd: '/', env: process.env }).catch(() => {});`;
	const script = join(team.teamDir, 'members/Ada/dashboard/feeds/long.sh');
	// The last has a handler of its own, as Vite does, and must get to finish.
	for (const [signal, own] of [['SIGTERM'], ['SIGHUP'], ['SIGINT'], ['SIGTERM', 'own']]) {
		const host = spawn(process.execPath, ['--input-type=module', '-e', code, script, ...(own ? [own] : [])], { stdio: 'ignore' });
		const ended = new Promise((resolve) => host.on('exit', (code, sig) => resolve(sig ?? code)));
		for (let i = 0; i < 100 && (await processesWith('7304')).length < 2; i++) await sleep(50);
		assert.equal((await processesWith('7304')).length, 2);
		host.kill(signal);
		assert.equal(await ended, own ? 0 : signal);
		assert.deepEqual(await survivors('7304'), []);
	}
});

test('a script that floods stdout or stderr is contained', async (t) => {
	const team = await makeTeam(t);
	await team.dash('feeds/flood.sh', 'yes 1234567890');
	await team.dash('feeds/noise.sh', 'yes noise | head -c 3000000 >&2\necho 1');
	const { run } = runnerFor(team);
	assert.match((await run('flood')).error, /more than 256 KB and was stopped/);
	assert.equal((await run('noise')).value, 1);
});

test('at most four scripts run at once', async (t) => {
	const team = await makeTeam(t);
	const names = Array.from({ length: 9 }, (_, i) => `f${i}`);
	for (const n of names) await team.dash(`feeds/${n}.sh`, 'sleep 0.1; echo 1');
	const { runner } = runnerFor(team);
	let peak = 0;
	const watch = setInterval(() => (peak = Math.max(peak, runner.active)), 5);
	await Promise.all(names.map((n) => runner.read('Ada', n)));
	await Promise.all(names.map((n) => runner.settle('Ada', n)));
	clearInterval(watch);
	assert.equal(peak, 4);
	assert.equal(runner.active, 0);
	for (const n of names) assert.equal((await runner.read('Ada', n)).value, 1);
});

test('data files: age is the file’s own, refresh from the sidecar, last good kept', async (t) => {
	const team = await makeTeam(t);
	const file = await team.write('.logs/dashboards/Ada/usage.json', { pct: 5 });
	const { clock, runner } = runnerFor(team);
	const at = new Date(clock.at - 10 * 60_000);
	await utimes(file, at, at);
	const read = () => runner.read('Ada', 'usage');
	const fresh = await read();
	assert.deepEqual([fresh.kind, fresh.value, fresh.asOf, fresh.refresh, fresh.stale], ['data', { pct: 5 }, at.getTime(), 300, false]);
	clock.at += 6 * 60_000;
	assert.equal((await read()).stale, true);
	await team.dash('feeds/usage.json', { refresh: 3600 });
	assert.deepEqual([(await read()).refresh, (await read()).stale], [3600, false]);
	await writeFile(file, '{"pct":');
	assert.deepEqual([(await read()).value, (await read()).error], [{ pct: 5 }, "contains something that isn't valid JSON"]);
	await rm(file);
	const gone = await read();
	assert.deepEqual([gone.value, gone.stale], [{ pct: 5 }, true]);
	assert.match(gone.error, /no feed called/);
});

test('feed names and links that lead elsewhere are refused', async (t) => {
	const team = await makeTeam(t, ['Ada', 'Bob']);
	const outside = join(team.repoRoot, 'outside.sh');
	const ran = join(team.repoRoot, 'ran');
	await writeFile(outside, `touch ${ran}; echo '"SECRET"'`);
	await writeFile(join(team.repoRoot, 'outside.json'), '"SECRET"');
	await team.dash('feeds/ok.sh', 'echo 1');
	await symlink(outside, join(team.teamDir, 'members/Ada/dashboard/feeds/evil.sh'));
	await mkdir(join(team.teamDir, '.logs/dashboards/Ada'), { recursive: true });
	await symlink(join(team.repoRoot, 'outside.json'), join(team.teamDir, '.logs/dashboards/Ada/data.json'));
	await symlink(team.repoRoot, join(team.teamDir, '.logs/dashboards/Bob'));
	const { runner, run } = runnerFor(team);
	for (const name of ['evil', 'data', '../ok', '../../outside', 'OK', 'ok.sh', '', 'ok\0', '__proto__']) {
		const out = await run(name);
		assert.equal(out.value, undefined, name);
		assert.ok(out.error, name);
	}
	const bob = await runner.read('Bob', 'outside');
	assert.match(bob.error, /symbolic link/);
	assert.equal((await readdir(team.repoRoot)).includes('ran'), false);
	assert.match((await listFeeds(team.teamDir, 'Ada')).find((f) => f.name === 'evil').error, /symbolic link/);
});
