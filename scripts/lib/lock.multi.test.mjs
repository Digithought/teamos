// The locks as they are really used: from several processes at once.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { isProcAlive, lockHolder, lockPath, procId, tryLock, updateJson, withLock } from './lock.mjs';

const lib = (path) => JSON.stringify(pathToFileURL(join(import.meta.dirname, path)).href);
const onLinux = { skip: procId() ? false : 'needs /proc' };

async function withTeam(t) {
	const teamDir = await mkdtemp(join(tmpdir(), 'teamos-multi-'));
	t.after(() => rm(teamDir, { recursive: true, force: true }));
	for (const m of ['Ann', 'Bo']) await mkdir(join(teamDir, 'members', m), { recursive: true });
	return teamDir;
}

/** Run a module script in `n` processes at once; `TEAM` and `N` (0..n-1) are defined in it. */
async function inProcesses(n, teamDir, script) {
	const children = Array.from({ length: n }, (_, i) =>
		spawn(process.execPath, ['--input-type=module', '-e', `const TEAM = ${JSON.stringify(teamDir)}; const N = ${i};\n${script}`], {
			stdio: ['ignore', 'inherit', 'inherit'],
		}),
	);
	const codes = await Promise.all(children.map(async (c) => (await once(c, 'exit'))[0]));
	assert.deepEqual(codes, codes.map(() => 0));
}

const items = async (teamDir, member, file, key = 'items') => JSON.parse(await readFile(join(teamDir, 'members', member, file), 'utf-8'))[key];

test('updateJson loses no change when processes write at once', async (t) => {
	const teamDir = await withTeam(t);
	const path = join(teamDir, 'count.json');
	await inProcesses(5, teamDir, `
		const { updateJson } = await import(${lib('lock.mjs')});
		for (let i = 0; i < 40; i++) await updateJson(TEAM, 'count', TEAM + '/count.json', { n: 0 }, (d) => { d.n++; });
	`);
	assert.equal(JSON.parse(await readFile(path, 'utf-8')).n, 200);
	assert.deepEqual((await readdir(teamDir)).filter((f) => f.endsWith('.tmp')), []);
	assert.deepEqual(await readdir(join(teamDir, '.logs', 'locks')), []);
});

test('updateJson refuses a file that is not JSON instead of replacing it', async (t) => {
	const teamDir = await withTeam(t);
	const path = join(teamDir, 'x.json');
	await writeFile(path, '{ "items": [1');
	await assert.rejects(updateJson(teamDir, 'x', path, {}, (d) => { d.a = 1; }), /not valid JSON/);
	assert.equal(await readFile(path, 'utf-8'), '{ "items": [1');
});

test('mail: deliveries and archiving from several processes all land', async (t) => {
	const teamDir = await withTeam(t);
	const first = Array.from({ length: 60 }, (_, i) => `old-${i}`);
	await writeFile(join(teamDir, 'members', 'Bo', 'inbox.json'), JSON.stringify({ items: first }));
	await inProcesses(4, teamDir, `
		const { FileMessagingAdapter } = await import(${lib('messaging/file.mjs')});
		const mail = new FileMessagingAdapter(TEAM);
		for (let i = 0; i < 20; i++) {
			if (N < 2) await mail.sendMessage({ from: 'Ann', to: ['Bo'], subject: 's', body: 'b' });
			else await mail.archiveMessage('Bo', 'old-' + ((N - 2) * 30 + i));
		}
	`);
	const inbox = await items(teamDir, 'Bo', 'inbox.json');
	const archives = await items(teamDir, 'Bo', 'archives.json');
	assert.equal(archives.length, 40);
	assert.equal(inbox.length, 60 - 40 + 40);
	assert.equal(new Set([...inbox, ...archives]).size, 100);
	assert.equal((await items(teamDir, 'Ann', 'sent.json')).length, 40);
});

test('schedule, triggers, watches and dashboards: additions from several processes all land', async (t) => {
	const teamDir = await withTeam(t);
	await inProcesses(4, teamDir, `
		const { FileScheduleAdapter } = await import(${lib('schedule/file.mjs')});
		const { FileTriggersAdapter } = await import(${lib('triggers/file.mjs')});
		const { FileWatchesAdapter } = await import(${lib('watches/file.mjs')});
		const { setPanel } = await import(${lib('dashboards/store.mjs')});
		const schedule = new FileScheduleAdapter(TEAM);
		const triggers = new FileTriggersAdapter(TEAM, TEAM);
		const watches = new FileWatchesAdapter(TEAM, TEAM, { up: { command: 'true' } });
		for (let i = 0; i < 8; i++) {
			await schedule.addEvent('Bo', { title: N + '-' + i, time: '2030-01-01T00:00:00Z' });
			await triggers.addTrigger('Bo', { priority: 'later', reason: N + '-' + i });
			await watches.addWatch('Bo', { probe: 'up', priority: 'later' });
			await watches.poll('Bo');
			await setPanel(TEAM, 'Bo', { id: 'p' + N + '-' + i, type: 'markdown', text: 'x' });
		}
	`);
	assert.equal((await items(teamDir, 'Bo', 'schedule.json', 'events')).length, 32);
	assert.equal((await items(teamDir, 'Bo', 'triggers.json')).length, 32);
	assert.equal((await items(teamDir, 'Bo', 'watched.json')).length, 32);
	const { layout } = JSON.parse(await readFile(join(teamDir, 'members', 'Bo', 'dashboard', 'dashboard.json'), 'utf-8'));
	assert.equal(layout.flatMap((s) => s.panels).length, 32);
});

test('a killed holder is replaced at once, not after the stale age', onLinux, async (t) => {
	const teamDir = await withTeam(t);
	const path = lockPath(teamDir, 'x');
	const child = spawn(process.execPath, ['--input-type=module', '-e', `
		const { withLock } = await import(${lib('lock.mjs')});
		await withLock(${JSON.stringify(path)}, () => { console.log('held'); return new Promise((r) => setTimeout(r, 60000)); });
	`], { stdio: ['ignore', 'pipe', 'inherit'] });
	await once(child.stdout, 'data');
	assert.equal(await tryLock(path), null);
	assert.equal((await lockHolder(path)).pid, child.pid);
	child.kill('SIGKILL');
	await once(child, 'exit');
	const started = Date.now();
	await withLock(path, () => {});
	assert.ok(Date.now() - started < 1000);
});

test('a live holder keeps its lock however old the file; a reused PID does not', onLinux, async (t) => {
	const teamDir = await withTeam(t);
	const path = lockPath(teamDir, 'x');
	const old = new Date(Date.now() - 3_600_000);
	await mkdir(join(teamDir, '.logs', 'locks'), { recursive: true });

	await writeFile(path, JSON.stringify({ proc: procId() }));
	await utimes(path, old, old);
	assert.equal(await tryLock(path), null);

	// The same PID, started at another time: somebody else's process now.
	const before = procId().replace(/\d+$/, (start) => String(Number(start) - 1));
	assert.equal(isProcAlive(before), false);
	await writeFile(path, JSON.stringify({ proc: before }));
	const lock = await tryLock(path);
	assert.ok(lock);
	await lock.release();
});

test('a holder from another PID namespace goes by age', async (t) => {
	const teamDir = await withTeam(t);
	const path = lockPath(teamDir, 'x');
	await mkdir(join(teamDir, '.logs', 'locks'), { recursive: true });
	const proc = `some-boot pid:[1] ${process.pid} 12345`;
	assert.equal(isProcAlive(proc), null);
	await writeFile(path, JSON.stringify({ proc }));
	assert.equal(await tryLock(path), null, 'fresh: may well be running');
	const old = new Date(Date.now() - 60_000);
	await utimes(path, old, old);
	const lock = await tryLock(path);
	assert.ok(lock);
	await lock.release();
});

test('a zombie does not hold a lock', onLinux, async () => {
	// The shell's child ends at once and stays uncollected while the shell, now a sleep, runs on.
	const parent = spawn('sh', ['-c', 'true & echo $!; exec sleep 5'], { stdio: ['ignore', 'pipe', 'ignore'] });
	const pid = Number(String((await once(parent.stdout, 'data'))[0]).trim());
	await new Promise((r) => setTimeout(r, 200));
	assert.equal(procId(pid), null);
	parent.kill();
});
