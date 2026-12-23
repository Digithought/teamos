import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { FileMessagingAdapter } from './messaging/file.mjs';
import { FileScheduleAdapter } from './schedule/file.mjs';
import { idleWait } from './state.mjs';
import { createWake, WAKE_MIN_GAP_MS } from './wake.mjs';

// Monitor is a system member; the host writes its messages straight into the
// store, as these tests do. Nate is human, Cy and Bo agents.
async function withTeam(fn) {
	const root = await mkdtemp(join(tmpdir(), 'teamos-wake-'));
	const teamDir = join(root, 'team');
	const wakeDir = join(root, 'wake');
	await mkdir(join(teamDir, 'messages'), { recursive: true });
	await mkdir(wakeDir);
	const members = [
		{ name: 'Nate', type: 'human' },
		{ name: 'Monitor', type: 'system' },
		{ name: 'Cy', type: 'ai', active: true },
		{ name: 'Bo', type: 'ai', active: true },
	];
	await writeFile(join(teamDir, 'members.json'), JSON.stringify({ members }), 'utf-8');
	try {
		await fn({ teamDir, wakeDir, messaging: new FileMessagingAdapter(teamDir), agents: members.slice(2) });
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

let seq = 0;
/** Write a message the way the host does and deliver it to `to`'s inbox. */
async function hostDeliver(teamDir, from, to) {
	const id = `2026-12-15T12-00-00.${String(seq++).padStart(3, '0')}Z-test`;
	await writeFile(
		join(teamDir, 'messages', `${id}.md`),
		`---\nid: ${id}\nfrom: ${from}\nto: [${to}]\nsubject: Alert\nsentAt: 2026-12-15T12:00:00.000Z\nask: fyi\n---\n\nbody\n`,
	);
	await mkdir(join(teamDir, 'members', to), { recursive: true });
	await writeFile(join(teamDir, 'members', to, 'inbox.json'), JSON.stringify({ items: [id] }));
	return id;
}

async function touch(wakeDir, name, at = Date.now()) {
	const path = join(wakeDir, name);
	await writeFile(path, '');
	await utimes(path, at / 1000, at / 1000);
}

function make(t, extra = {}) {
	const logs = [];
	const wake = createWake({ ...t, members: t.agents, consumed: {}, log: (l) => logs.push(l), ...extra });
	return { wake, logs };
}

test('a Monitor message plus its wake marker wakes that member once', async () => {
	await withTeam(async (t) => {
		await hostDeliver(t.teamDir, 'Monitor', 'Cy');
		const { wake } = make(t);
		assert.equal(await wake.pending(), false, 'no marker yet');
		await touch(t.wakeDir, 'Cy');
		assert.equal(await wake.pending(), true);
		assert.deepEqual((await wake.take()).map((m) => m.name), ['Cy']);
		assert.equal(await wake.pending(), false, 'the marker is used up');
		assert.deepEqual(await wake.take(), []);
	});
});

test('the fast path fires only for a system sender: a marker for mail from anyone else is ignored', async () => {
	await withTeam(async (t) => {
		await hostDeliver(t.teamDir, 'Nate', 'Cy');
		await hostDeliver(t.teamDir, 'Bo', 'Bo');
		await touch(t.wakeDir, 'Cy');
		await touch(t.wakeDir, 'Bo');
		const { wake, logs } = make(t);
		assert.equal(await wake.pending(), false);
		assert.deepEqual(await wake.take(), []);
		assert.equal(logs.length, 2);
		assert.match(logs[0], /Wake marker for Cy ignored/);
		// Used up: a later Monitor message without a new touch does not wake Cy.
		await hostDeliver(t.teamDir, 'Monitor', 'Cy');
		assert.equal(await wake.pending(), false);
	});
});

test('without a wake dir the fast path is off', async () => {
	await withTeam(async (t) => {
		assert.equal(make(t, { wakeDir: undefined }).wake, null);
	});
});

test('a member woken recently waits out the gap; a newer marker wakes it after', async () => {
	await withTeam(async (t) => {
		let now = Date.now();
		await hostDeliver(t.teamDir, 'Monitor', 'Cy');
		const { wake } = make(t, { now: () => now });
		await touch(t.wakeDir, 'Cy', now - 2000);
		assert.equal((await wake.take()).length, 1);
		await touch(t.wakeDir, 'Cy', now - 1000);
		assert.equal(await wake.pending(), false, 'inside the gap');
		now += WAKE_MIN_GAP_MS;
		assert.equal(await wake.pending(), true);
	});
});

test('a member running in a lane is not woken; the marker waits for them', async () => {
	await withTeam(async (t) => {
		await hostDeliver(t.teamDir, 'Monitor', 'Cy');
		await touch(t.wakeDir, 'Cy');
		let busy = true;
		const { wake } = make(t, { isBusy: async (name) => name === 'Cy' && busy });
		assert.equal(await wake.pending(), false);
		assert.deepEqual(await wake.take(), []);
		busy = false;
		assert.deepEqual((await wake.take()).map((m) => m.name), ['Cy']);
	});
});

test('an idle runner starts the next pass when a wake falls due, without waiting out its poll', async () => {
	await withTeam(async (t) => {
		await hostDeliver(t.teamDir, 'Monitor', 'Cy');
		await touch(t.wakeDir, 'Cy');
		const { wake } = make(t);
		const started = Date.now();
		const reason = await idleWait(60_000, t.teamDir, t.agents, {}, {}, async () => [], null, {}, wake);
		assert.equal(reason, 'wake');
		assert.ok(Date.now() - started < 1000);
	});
});

// ── On-time events ──

const DUE = '2026-12-15T12:00:00.000Z';
const at = (iso) => Date.parse(iso);

async function withSchedule(fn) {
	await withTeam(async (t) => {
		const clock = { now: at(DUE) };
		const schedule = new FileScheduleAdapter(t.teamDir);
		const { wake } = make(t, { wakeDir: undefined, schedule, now: () => clock.now });
		await fn({ ...t, schedule, wake, clock, woken: async () => (await wake.take()).map((m) => m.name) });
	});
}

test('an on-time event wakes its owner once it is due; an ordinary one does not', async () => {
	await withSchedule(async ({ schedule, wake, clock, woken }) => {
		await schedule.addEvent('Bo', { title: 'Check-in', time: DUE });
		await schedule.addEvent('Cy', { title: 'Release', time: DUE, onTime: true });
		clock.now -= 1;
		assert.equal(await wake.pending(), false, 'not due yet');
		clock.now += 1;
		assert.equal(await wake.pending(), true);
		assert.deepEqual(await woken(), ['Cy']);
		assert.deepEqual(await woken(), [], 'once');
	});
});

test('after a failed cycle an on-time event wakes its owner again when the gap has passed; after a good one it is gone', async () => {
	await withSchedule(async ({ schedule, clock, woken }) => {
		await schedule.addEvent('Cy', { title: 'Release', time: DUE, onTime: true });
		assert.deepEqual(await woken(), ['Cy']);
		clock.now += WAKE_MIN_GAP_MS - 1;
		assert.deepEqual(await woken(), []);
		clock.now += 1;
		assert.deepEqual(await woken(), ['Cy']);
		await schedule.acknowledgeDue('Cy', new Date(clock.now));
		clock.now += WAKE_MIN_GAP_MS;
		assert.deepEqual(await woken(), []);
	});
});

test('an on-time event that falls due right after another woke its owner does not wait out the gap', async () => {
	await withSchedule(async ({ schedule, clock, woken }) => {
		await schedule.addEvent('Cy', { title: 'Cut', time: DUE, onTime: true });
		await schedule.addEvent('Cy', { title: 'Verify', time: '2026-12-15T12:01:00.000Z', onTime: true });
		assert.deepEqual(await woken(), ['Cy']);
		await schedule.acknowledgeDue('Cy', new Date(clock.now));
		clock.now += 60_000;
		assert.deepEqual(await woken(), ['Cy']);
	});
});

test('an on-time event of a member running in a lane waits for them', async () => {
	await withTeam(async (t) => {
		const schedule = new FileScheduleAdapter(t.teamDir);
		await schedule.addEvent('Cy', { title: 'Release', time: DUE, onTime: true });
		let busy = true;
		const { wake } = make(t, { wakeDir: undefined, schedule, isBusy: async () => busy });
		assert.deepEqual(await wake.take(), []);
		busy = false;
		assert.deepEqual((await wake.take()).map((m) => m.name), ['Cy']);
	});
});

test('alerts go before on-time events, events go longest due first, and a member with both runs once', async () => {
	await withTeam(async (t) => {
		const members = [...t.agents, { name: 'Di' }];
		const schedule = new FileScheduleAdapter(t.teamDir);
		await schedule.addEvent('Cy', { title: 'Later', time: '2026-12-15T12:05:00.000Z', onTime: true });
		await schedule.addEvent('Di', { title: 'Sooner', time: DUE, onTime: true });
		await schedule.addEvent('Bo', { title: 'Soonest', time: '2026-12-15T11:00:00.000Z', onTime: true });
		await hostDeliver(t.teamDir, 'Monitor', 'Bo');
		await touch(t.wakeDir, 'Bo');
		const { wake } = make(t, { agents: members, members, schedule });
		assert.deepEqual((await wake.take()).map((m) => m.name), ['Bo', 'Di', 'Cy']);
		assert.deepEqual(await wake.take(), []);
	});
});
