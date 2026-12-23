import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, appendFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { busyWith, checkStop, claimMember, otherRunners, ownStopFile, registerRunner, splitBusy } from './claims.mjs';
import { isProcAlive, procId } from './lock.mjs';

const CLAIMS = JSON.stringify(pathToFileURL(join(import.meta.dirname, 'claims.mjs')).href);
const LOCK = JSON.stringify(pathToFileURL(join(import.meta.dirname, 'lock.mjs')).href);
const onLinux = { skip: procId() ? false : 'needs /proc' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const exists = (path) => access(path).then(() => true, () => false);

async function withTeam(t) {
	const teamDir = await mkdtemp(join(tmpdir(), 'teamos-claims-'));
	t.after(() => rm(teamDir, { recursive: true, force: true }));
	return teamDir;
}

const node = (script, stdio = ['pipe', 'pipe', 'inherit']) => spawn(process.execPath, ['--input-type=module', '-e', script], { stdio });

test('processes competing for members never run one twice at once', async (t) => {
	const teamDir = await withTeam(t);
	const log = join(teamDir, 'log');
	await writeFile(log, '');
	const script = `
		import { appendFileSync } from 'node:fs';
		const { claimMember } = await import(${CLAIMS});
		let runs = 0;
		while (runs < 15) {
			const member = ['Ann', 'Bo'][Math.floor(Math.random() * 2)];
			const claim = await claimMember(${JSON.stringify(teamDir)}, member, 'r' + process.pid);
			if (!claim) { await new Promise((r) => setTimeout(r, 1)); continue; }
			appendFileSync(${JSON.stringify(log)}, member + ' + ' + process.pid + '\\n');
			await claim.update({ agent: null });
			await new Promise((r) => setTimeout(r, Math.random() * 6));
			appendFileSync(${JSON.stringify(log)}, member + ' - ' + process.pid + '\\n');
			await claim.release();
			runs++;
		}`;
	const children = Array.from({ length: 5 }, () => node(script));
	for (const [code] of await Promise.all(children.map((c) => once(c, 'exit')))) assert.equal(code, 0);
	const lines = (await readFile(log, 'utf-8')).trim().split('\n');
	assert.equal(lines.length, 5 * 15 * 2);
	const running = {};
	for (const line of lines) {
		const [member, what, pid] = line.split(' ');
		if (what === '+') {
			assert.equal(running[member], undefined, `${member} started twice`);
			running[member] = pid;
		} else {
			assert.equal(running[member], pid);
			delete running[member];
		}
	}
});

test('a busy member is reported and refused, and free again on release', async (t) => {
	const teamDir = await withTeam(t);
	const claim = await claimMember(teamDir, 'Ann', 'research');
	assert.equal(await claimMember(teamDir, 'Ann'), null);
	assert.equal(await busyWith(teamDir, 'Ann'), 'research');
	const { free, busy } = await splitBusy(teamDir, [{ name: 'Ann' }, { name: 'Bo' }]);
	assert.deepEqual([free, busy], [[{ name: 'Bo' }], [{ name: 'Ann', runner: 'research' }]]);
	await claim.release();
	assert.equal(await busyWith(teamDir, 'Ann'), null);
	// An update racing the release must not bring the claim back.
	const again = await claimMember(teamDir, 'Ann');
	again.update({ agent: 'x' });
	await again.release();
	assert.equal(await busyWith(teamDir, 'Ann'), null);
});

test("a killed runner's member is free at once, and its orphaned agent is ended by whoever takes over", onLinux, async (t) => {
	const teamDir = await withTeam(t);
	const runner = node(`
		import { spawn } from 'node:child_process';
		const { claimMember } = await import(${CLAIMS});
		const { procId } = await import(${LOCK});
		const claim = await claimMember(${JSON.stringify(teamDir)}, 'Ann', 'research');
		const agent = spawn('sleep', ['60'], { stdio: 'ignore' });
		await claim.update({ agent: procId(agent.pid) });
		console.log(procId(agent.pid));
		setInterval(() => {}, 1000);`);
	const agent = String((await once(runner.stdout, 'data'))[0]).trim();
	assert.equal(await claimMember(teamDir, 'Ann'), null);
	runner.kill('SIGKILL');
	await once(runner, 'exit');
	assert.equal(isProcAlive(agent), true, 'the agent outlives its runner');
	assert.equal(await busyWith(teamDir, 'Ann'), null);
	const claim = await claimMember(teamDir, 'Ann');
	assert.ok(claim);
	for (let i = 0; i < 50 && isProcAlive(agent); i++) await sleep(20);
	assert.equal(isProcAlive(agent), false);
	await claim.release();
});

test('.stop reaches every live runner once, whichever sees it first', async (t) => {
	for (const first of ['main', 'research']) {
		const teamDir = await withTeam(t);
		const runners = [await registerRunner(teamDir), await registerRunner(teamDir, 'research'), await registerRunner(teamDir, 'film')];
		const names = runners.map((r) => r.name);
		assert.deepEqual((await otherRunners(teamDir, 'main')).sort(), ['film', 'research']);
		assert.equal(await checkStop(teamDir, 'main'), false);
		await writeFile(join(teamDir, '.stop'), '');
		assert.equal(await checkStop(teamDir, first), true);
		assert.equal(await exists(join(teamDir, '.stop')), false, 'used up');
		for (const name of names.filter((n) => n !== first)) assert.equal(await checkStop(teamDir, name), true, name);
		for (const name of names) assert.equal(await checkStop(teamDir, name), false, `${name} once only`);
		for (const r of runners) await r.release();
		assert.deepEqual(await otherRunners(teamDir, 'main'), []);
	}
});

test('runners that see .stop together all stop, and leave nothing behind', async (t) => {
	const teamDir = await withTeam(t);
	const names = ['main', 'a', 'b', 'c'];
	for (const name of names) await registerRunner(teamDir, name);
	await writeFile(join(teamDir, '.stop'), '');
	assert.deepEqual(await Promise.all(names.map((n) => checkStop(teamDir, n))), [true, true, true, true]);
	assert.equal(await exists(join(teamDir, '.stop')), false);
});

test('without lanes .stop is just used up; a dead lane is not left a stop file', onLinux, async (t) => {
	const teamDir = await withTeam(t);
	const dead = node(`
		const { registerRunner } = await import(${CLAIMS});
		await registerRunner(${JSON.stringify(teamDir)}, 'research');
		console.log('up'); setInterval(() => {}, 1000);`);
	await once(dead.stdout, 'data');
	dead.kill('SIGKILL');
	await once(dead, 'exit');
	await registerRunner(teamDir);
	await writeFile(join(teamDir, '.stop'), '');
	assert.equal(await checkStop(teamDir), true);
	assert.equal(await exists(join(teamDir, '.stop')), false);
	assert.deepEqual((await readdir(join(teamDir, '.logs'))).filter((f) => f.endsWith('.stop')), []);
});

test("a runner's own stop file stops it alone; one left from before it started does not", async (t) => {
	const teamDir = await withTeam(t);
	await mkdir(join(teamDir, '.logs'), { recursive: true });
	await appendFile(ownStopFile(teamDir, 'research'), '');
	await registerRunner(teamDir);
	await registerRunner(teamDir, 'research');
	assert.equal(await checkStop(teamDir, 'research'), false);
	await appendFile(ownStopFile(teamDir, 'research'), '');
	assert.equal(await checkStop(teamDir), false);
	assert.equal(await checkStop(teamDir, 'research'), true);
	assert.equal(await checkStop(teamDir, 'research'), false);
});

test('a lane name is used once; a second main run gets its own', onLinux, async (t) => {
	const teamDir = await withTeam(t);
	await registerRunner(teamDir, 'research');
	await assert.rejects(registerRunner(teamDir, 'research'), /already running/);
	assert.equal((await registerRunner(teamDir)).name, 'main');
	assert.equal((await registerRunner(teamDir)).name, `main-${process.pid}`);
});
