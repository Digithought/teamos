// Lanes end to end: real runner processes over a throwaway team, each in its
// own git checkout, with a stub `claude` that notes when it ran and for whom.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { registerRunner } from './claims.mjs';
import { checkLink, laneOptionError, openLane } from './lane.mjs';
import { snapshotDirty } from './leftovers.mjs';
import { FileTriggersAdapter } from './triggers/file.mjs';

const RUN = join(import.meta.dirname, '..', 'run.mjs');
const git = (cwd, ...args) =>
	execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const json = async (path) => JSON.parse(await readFile(path, 'utf-8'));
const exists = (path) => access(path).then(() => true, () => false);

/** A host project with team/ ignored the usual way, and `lanes` clones of it that link to its team/. */
async function setup(t, { members = ['Ann', 'Bo', 'Cy'], lanes = ['lane1'], cycleMs = 300 } = {}) {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'teamos-lane-')));
	t.after(() => rm(root, { recursive: true, force: true }));
	const main = join(root, 'main');
	const teamDir = join(main, 'team');
	await mkdir(main);
	git(main, 'init', '-q', '-b', 'dev');
	await writeFile(join(main, '.gitignore'), 'team/\n');
	await writeFile(join(main, 'code.txt'), 'one\n');
	git(main, 'add', '-A');
	git(main, 'commit', '-qm', 'first');
	await mkdir(teamDir);
	await writeFile(join(teamDir, 'members.json'), JSON.stringify({ members: members.map((name) => ({ name, title: name, type: 'ai', active: true })) }));
	await writeFile(join(teamDir, 'schema.json'), JSON.stringify({ version: 999 }));
	await writeFile(join(teamDir, 'teamos.config.json'), JSON.stringify({ schedule: { autoEvents: { weeklySelfAssessment: false, dailyCheckin: false } } }));
	for (const name of members) {
		await mkdir(join(teamDir, 'members', name), { recursive: true });
		await writeFile(join(teamDir, 'members', name, 'todo.json'), JSON.stringify({ items: [{ id: `${name}-1`, title: 'think', priority: 'pressing' }] }));
	}
	const checkouts = {};
	for (const lane of lanes) {
		checkouts[lane] = join(root, lane);
		git(root, 'clone', '-q', main, lane);
		await symlink(teamDir, join(checkouts[lane], 'team'));
	}

	// The stub stays at work for a while, then leaves its todo open: there is always more to do.
	const bin = join(root, 'bin');
	const log = join(root, 'runs.log');
	await mkdir(bin);
	await writeFile(log, '');
	await writeFile(join(bin, 'claude'), `#!${process.execPath}
const { appendFileSync, readFileSync } = require('node:fs');
const note = (what) => appendFileSync(${JSON.stringify(log)}, JSON.stringify({ what, member: process.env.TEAMOS_MEMBER_NAME, pid: process.pid, cwd: process.cwd(), at: Date.now(),
	team: process.env.TEAMOS_TEAM_DIR, lane: /Lane: (\\S+)[^]*NO BUILDS/.exec(readFileSync(process.argv[process.argv.indexOf('--append-system-prompt-file') + 1], 'utf-8'))?.[1] ?? null }) + '\\n');
note('start');
setTimeout(() => { note('end'); console.log(JSON.stringify({ type: 'result', is_error: false, result: 'ok' })); }, ${cycleMs});
`, { mode: 0o755 });
	const rules = join(root, 'rules.md');
	await writeFile(rules, 'NO BUILDS in this lane.\n');

	const env = { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` };
	for (const key of ['TEAMOS_TEAM_DIR', 'TEAMOS_WAKE_DIR', 'RUNNER_RESTART_EXIT_CODE', 'TEAMOS_MEMBER_NAME']) delete env[key];
	const run = (cwd, ...args) => {
		const child = spawn(process.execPath, [RUN, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
		t.after(() => child.kill('SIGKILL'));
		const proc = { child, out: '' };
		for (const stream of [child.stdout, child.stderr]) stream.on('data', (d) => (proc.out += d));
		proc.done = once(child, 'exit').then(([code]) => code);
		return proc;
	};
	const runs = async () => (await readFile(log, 'utf-8')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
	return { root, main, teamDir, checkouts, rules, run, runs, laneArgs: (name, who) => ['--lane', name, '--members', who, '--lane-prompt', rules] };
}

/** Replays the stub's notes: fails if a member ran twice at once; returns the most that ran together. */
function replay(notes) {
	const running = new Map();
	let most = 0;
	for (const n of notes) {
		if (n.what === 'start') {
			assert.ok(!running.has(n.member), `${n.member} ran twice at once`);
			running.set(n.member, n.pid);
			most = Math.max(most, running.size);
		} else running.delete(n.member);
	}
	return most;
}

test('the main loop and two lanes run members side by side, never one twice, and .stop ends them all', async (t) => {
	// Three members each and two other runners: always one free, so no runner goes idle.
	const s = await setup(t, { members: ['Ann', 'Bo', 'Cy', 'Di'], lanes: ['think', 'film'], cycleMs: 1200 });
	// The main loop would otherwise start with a clerk run; nothing here is about that.
	const main = s.run(s.main, '--no-commit', '--no-clerk', '--max-cycles', '1000');
	const lanes = [
		s.run(s.checkouts.think, ...s.laneArgs('think', 'Ann,Bo,Cy'), '--max-cycles', '1000'),
		s.run(s.checkouts.film, ...s.laneArgs('film', 'Bo,Cy,Di'), '--max-cycles', '1000'),
	];
	while ((await s.runs()).length < 24) {
		for (const p of [main, ...lanes]) assert.equal(p.child.exitCode, null, p.out);
		await new Promise((r) => setTimeout(r, 100));
	}
	await writeFile(join(s.teamDir, '.stop'), '');
	assert.deepEqual(await Promise.all([main, ...lanes].map((p) => p.done)), [0, 0, 0]);
	assert.equal(await exists(join(s.teamDir, '.stop')), false);

	const notes = await s.runs();
	assert.equal(replay(notes), 3, 'three at once');
	const from = (cwd) => notes.filter((n) => n.cwd === cwd);
	assert.ok(from(s.main).every((n) => n.lane === null));
	assert.ok(from(s.checkouts.think).length > 0 && from(s.checkouts.think).every((n) => n.lane === 'think' && n.member !== 'Di'));
	assert.ok(from(s.checkouts.film).length > 0 && from(s.checkouts.film).every((n) => n.lane === 'film' && n.member !== 'Ann'));
	assert.ok(notes.every((n) => n.team === s.teamDir), 'every agent gets the directory itself, not the link');

	const logs = await readdir(join(s.teamDir, '.logs'));
	assert.deepEqual(logs.filter((f) => f.startsWith('scheduler-state')).sort(), ['scheduler-state.film.json', 'scheduler-state.json', 'scheduler-state.think.json']);
	assert.deepEqual(logs.filter((f) => f.endsWith('.stop') || f.endsWith('.prompt.md')), []);
	assert.deepEqual(await readdir(join(s.teamDir, '.logs', 'locks')), [], 'all claims given back');
});

test("a lane's own stop file ends it and leaves the main loop running; the main loop does the upkeep", async (t) => {
	const s = await setup(t);
	await writeFile(join(s.teamDir, 'memos.json'), JSON.stringify({ items: [{ title: 'old', postedAt: '2020-01-01T00:00:00Z', expiresAt: '2020-01-02T00:00:00Z' }] }));
	assert.equal(await s.run(s.checkouts.lane1, ...s.laneArgs('lane1', 'Ann'), '--once', '--max-cycles', '1').done, 0);
	assert.equal((await json(join(s.teamDir, 'memos.json'))).items.length, 1, 'no housekeeping from a lane');
	assert.equal(await s.run(s.main, '--no-commit', '--no-clerk', '--once', '--max-cycles', '1').done, 0);
	assert.equal((await json(join(s.teamDir, 'memos.json'))).items.length, 0);

	const lane = s.run(s.checkouts.lane1, ...s.laneArgs('lane1', 'Ann,Bo'), '--max-cycles', '1000');
	const main = s.run(s.main, '--no-commit', '--no-clerk', '--max-cycles', '1000');
	while ((await s.runs()).length < 14) await new Promise((r) => setTimeout(r, 50));
	await writeFile(join(s.teamDir, '.logs', 'lane1.stop'), '');
	assert.equal(await lane.done, 0);
	assert.equal(main.child.exitCode, null);
	await writeFile(join(s.teamDir, '.stop'), '');
	assert.equal(await main.done, 0);
	replay(await s.runs());
});

test('a member busy elsewhere is skipped without spinning through the pass', async (t) => {
	const s = await setup(t, { members: ['Ann'], cycleMs: 3000 });
	const lane = s.run(s.checkouts.lane1, ...s.laneArgs('lane1', 'Ann'), '--once', '--max-cycles', '1');
	while ((await s.runs()).length < 1) await new Promise((r) => setTimeout(r, 20));
	const main = s.run(s.main, '--no-commit', '--no-clerk', '--once');
	assert.equal(await main.done, 0);
	assert.match(main.out, /No work at any eligible priority; running elsewhere: Ann \(lane1\)/);
	assert.match(main.out, /Done — 0 cycle\(s\), 0 member run\(s\)/);
	assert.equal(await lane.done, 0);
	assert.equal((await s.runs()).length, 2);
});

test('a member whose work another runner finished meanwhile is not run for nothing', async (t) => {
	const s = await setup(t, { members: ['Ann', 'Bo'], cycleMs: 1500 });
	const other = await registerRunner(s.teamDir, 'lane1');
	const main = s.run(s.main, '--no-commit', '--no-clerk', '--once', '--max-cycles', '1');
	while ((await s.runs()).length < 1) await new Promise((r) => setTimeout(r, 20));
	await writeFile(join(s.teamDir, 'members', 'Bo', 'todo.json'), JSON.stringify({ items: [] }));
	assert.equal(await main.done, 0);
	assert.match(main.out, /Bo has no pressing work left — skipping/);
	assert.deepEqual((await s.runs()).map((n) => n.member), ['Ann', 'Ann']);
	await other.release();
});

test('a lane that gets the same name, bad members or no members does not start', async (t) => {
	const s = await setup(t, { cycleMs: 2000 });
	const first = s.run(s.checkouts.lane1, ...s.laneArgs('lane1', 'Ann'), '--once', '--max-cycles', '1');
	while ((await s.runs()).length < 1) await new Promise((r) => setTimeout(r, 20));
	const second = s.run(s.checkouts.lane1, ...s.laneArgs('lane1', 'Bo'), '--once');
	assert.equal(await second.done, 1);
	assert.match(second.out, /already running/);
	const unknown = s.run(s.checkouts.lane1, ...s.laneArgs('other', 'Zed'), '--once');
	assert.equal(await unknown.done, 1);
	assert.match(unknown.out, /not an active AI member: Zed/);
	const none = s.run(s.checkouts.lane1, '--lane', 'other');
	assert.equal(await none.done, 1);
	assert.match(none.out, /needs --members/);
	assert.equal(await first.done, 0);
});

test('lane options', () => {
	const ok = { lane: 'think-1', members: ['Ann'] };
	assert.equal(laneOptionError(ok), null);
	assert.equal(laneOptionError({ lane: null, members: null }), null);
	for (const lane of ['main', 'main-2', 'a/b', 'A', '']) if (lane) assert.match(laneOptionError({ ...ok, lane }), /not a usable name/);
	assert.match(laneOptionError({ lane: null, members: ['Ann'] }), /needs --lane/);
	assert.match(laneOptionError({ ...ok, clerkOnly: true }), /--clerk-only/);
	assert.match(laneOptionError({ lane: null, members: null, laneHeavy: true }), /needs --lane$/);
	assert.match(laneOptionError({ ...ok, laneHeavy: true }), /needs --lane-prompt/);
	assert.equal(laneOptionError({ ...ok, laneHeavy: true, lanePrompt: 'app.md' }), null);
});

test('opening a lane keeps the team link out of git', async (t) => {
	const s = await setup(t);
	const checkout = s.checkouts.lane1;
	assert.match(git(checkout, 'status', '--porcelain'), /team/, 'the team/ entry does not cover a link');
	const lane = await openLane({ name: 'lane1', checkout, promptFile: s.rules });
	assert.equal(lane.teamDir, s.teamDir);
	assert.equal(git(checkout, 'status', '--porcelain'), '');
	await openLane({ name: 'lane1', checkout });
	assert.equal((await readFile(join(checkout, '.git', 'info', 'exclude'), 'utf-8')).match(/^\/team$/gm).length, 1);

	await writeFile(join(checkout, 'new.txt'), 'x');
	assert.deepEqual([...snapshotDirty(checkout, lane.teamDir).keys()], ['new.txt']);
	git(checkout, 'add', '-A');
	assert.equal(git(checkout, 'diff', '--cached', '--name-only'), 'new.txt');

	await checkLink(lane);
	await unlink(join(checkout, 'team'));
	await assert.rejects(checkLink(lane), /no longer leads to/);
	await mkdir(join(checkout, 'team'));
	await assert.rejects(checkLink(lane), /no longer leads to/);
});

test('a lane is refused in the main checkout, and where git tracks team/', async (t) => {
	const s = await setup(t);
	await assert.rejects(openLane({ name: 'x', checkout: s.main }), /its own checkout/);
	const checkout = s.checkouts.lane1;
	await unlink(join(checkout, 'team'));
	await mkdir(join(checkout, 'team'));
	await writeFile(join(checkout, 'team', 'org.md'), 'x');
	git(checkout, 'add', '-f', 'team/org.md');
	await rm(join(checkout, 'team'), { recursive: true });
	await symlink(s.teamDir, join(checkout, 'team'));
	await assert.rejects(openLane({ name: 'x', checkout }), /tracked by git/);
});

test("a lane reads commit matches but never moves the cursor, so a stale checkout can't re-fire cleared ones", async (t) => {
	const s = await setup(t);
	const scanning = () => new FileTriggersAdapter(s.teamDir, s.main);
	const lane = () => new FileTriggersAdapter(s.teamDir, s.checkouts.lane1, { scan: false });
	const { id } = await scanning().addTrigger('Ann', { priority: 'today' });
	await writeFile(join(s.main, 'code.txt'), 'two\n');
	git(s.main, 'commit', '-qam', 'second');
	assert.deepEqual(await lane().pendingMatches('Ann'), [], 'not found yet');
	assert.equal((await scanning().pendingMatches('Ann')).length, 1);
	assert.equal((await lane().pendingMatches('Ann')).length, 1);
	await lane().clearMatches('Ann', { triggerId: id });
	assert.deepEqual(await lane().pendingMatches('Ann'), []);
	assert.deepEqual(await scanning().pendingMatches('Ann'), []);
});

test('work marked for the main loop waits for it: a lane skips it, keeps its events due, then gives the main loop a turn', async (t) => {
	const s = await setup(t, { members: ['Ann', 'Bo'] });
	const file = (name, what) => join(s.teamDir, 'members', name, what);
	const mark = { id: 'm', title: 'click through', priority: 'pressing', mainLoop: true };
	await writeFile(file('Ann', 'todo.json'), JSON.stringify({ items: [mark] }));
	const event = (title, extra) => ({ id: title, title, time: '2026-01-01T00:00:00.000Z', ...extra });
	await writeFile(file('Bo', 'schedule.json'), JSON.stringify({ events: [event('suite', { mainLoop: true }), event('note')] }));

	const lane = () => s.run(s.checkouts.lane1, ...s.laneArgs('lane1', 'Ann,Bo'), '--once', '--max-cycles', '3').done;
	const ran = async () => (await s.runs()).filter((n) => n.what === 'start').map((n) => n.member);
	assert.equal(await lane(), 0);
	assert.deepEqual(await ran(), ['Bo'], 'Ann has nothing for a lane; Bo, once');
	assert.deepEqual((await json(file('Bo', 'schedule.json'))).events.map((e) => e.title), ['suite']);
	assert.equal(await lane(), 0);
	assert.deepEqual(await ran(), ['Bo'], "the main loop's turn, in every later lane run too");

	assert.equal(await s.run(s.main, '--no-commit', '--no-clerk', '--once', '--max-cycles', '1').done, 0);
	assert.deepEqual(await ran(), ['Bo', 'Ann', 'Bo']);
	assert.deepEqual((await json(file('Bo', 'schedule.json'))).events, []);
	assert.equal(await lane(), 0);
	assert.deepEqual((await ran()).slice(3), ['Bo', 'Bo', 'Bo'], 'nothing marked is left on Bo, so nothing holds the lane back');
});

test('a heavy lane does marked work, clears its events, and is not brought straight back by what it leaves', async (t) => {
	const s = await setup(t, { members: ['Ann', 'Bo', 'Cy'] });
	const file = (name, what) => join(s.teamDir, 'members', name, what);
	await writeFile(file('Ann', 'todo.json'), JSON.stringify({ items: [{ id: 'm', title: 'run the suite', priority: 'pressing', mainLoop: true }] }));
	await writeFile(file('Bo', 'schedule.json'), JSON.stringify({ events: [{ id: 'e', title: 'look', time: '2026-01-01T00:00:00.000Z', mainLoop: true }] }));

	const lane = (...args) => s.run(s.checkouts.lane1, ...s.laneArgs('lane1', 'Ann,Bo,Cy'), '--once', '--max-cycles', '3', ...args);
	const ran = async () => (await s.runs()).filter((n) => n.what === 'start').map((n) => n.member);
	const heavy = lane('--lane-heavy');
	assert.equal(await heavy.done, 0);
	assert.match(heavy.out, /\[heavy lane lane1\]/);
	assert.deepEqual(await ran(), ['Ann', 'Bo'], 'once each; Cy has nothing marked');
	assert.deepEqual((await json(file('Bo', 'schedule.json'))).events, []);
	assert.equal(await lane('--lane-heavy').done, 0);
	assert.deepEqual(await ran(), ['Ann', 'Bo'], 'nor in a later run');
	assert.equal(await lane('--max-cycles', '1').done, 0);
	assert.deepEqual((await ran()).slice(2), ['Bo', 'Cy'], 'what is left on Ann is for the main loop');
});
