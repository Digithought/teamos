import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildCyclePrompt, buildInboxSection } from './cycle.mjs';
import { HEAVY_GAP_MS, heavyLaneHasWork, isMainLoopsTurn, MAIN_TURN_MS, noteLaneRun } from './lane.mjs';
import { FileMessagingAdapter } from './messaging/file.mjs';
import { FileScheduleAdapter } from './schedule/file.mjs';
import { saveSchedulerState } from './state.mjs';
import { FileTasksAdapter } from './tasks/file.mjs';
import { ensureLogsDir } from './util.mjs';
import { ensureDailyCheckinEvents, memberHasWork, resolveCycleSettings } from './work-detection.mjs';

async function withTeam(fn) {
	const dir = await mkdtemp(join(tmpdir(), 'teamos-work-'));
	const members = ['alice', 'bob', 'carol'].map((name) => ({ name }));
	await writeFile(join(dir, 'members.json'), JSON.stringify({ members }), 'utf-8');
	try {
		await fn(dir, new FileMessagingAdapter(dir));
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

test('To-addressed mail is pressing work; Cc-only mail waits for today', async () => {
	await withTeam(async (dir, messaging) => {
		await messaging.sendMessage({ from: 'alice', to: ['bob'], cc: ['carol'], subject: 'Review', body: 'x' });
		const adapters = { messaging };
		assert.equal(await memberHasWork('bob', 'pressing', dir, adapters), true);
		assert.equal(await memberHasWork('carol', 'pressing', dir, adapters), false);
		assert.equal(await memberHasWork('carol', 'today', dir, adapters), true);
		assert.equal(await memberHasWork('carol', 'later', dir, adapters), true);
	});
});

test('a member in both To and Cc is treated as To', async () => {
	await withTeam(async (dir, messaging) => {
		await messaging.sendMessage({ from: 'alice', to: ['bob'], cc: ['bob'], subject: 'Both', body: 'x' });
		assert.equal(await memberHasWork('bob', 'pressing', dir, { messaging }), true);
	});
});

test('ensureDailyCheckinEvents does not re-inject after the member renames and re-cadences the event in place', async () => {
	await withTeam(async (dir) => {
		const schedule = new FileScheduleAdapter(dir);
		const members = [{ name: 'alice' }];
		await ensureDailyCheckinEvents(members, schedule);

		const [event] = await schedule.listEvents('alice');
		await schedule.updateEvent('alice', event.id, {
			title: 'Weekly Check-in',
			recurrence: { frequency: 'weekly', interval: 1 },
		});

		await ensureDailyCheckinEvents(members, schedule);

		const events = await schedule.listEvents('alice');
		assert.equal(events.length, 1, 'renaming the injected event must not cause a second one to be added');
	});
});

test('inbox prompt lists To-addressed mail before Cc-only mail', async () => {
	await withTeam(async (_dir, messaging) => {
		await messaging.sendMessage({ from: 'alice', to: ['bob'], subject: 'Direct', body: 'x' });
		// Sent later, so newer — it would sort first without the role split.
		await messaging.sendMessage({ from: 'alice', to: ['carol'], cc: ['bob'], subject: 'Copied', body: 'x' });
		const text = (await buildInboxSection('bob', messaging)).join('\n');
		const direct = text.indexOf('### Direct');
		const ccHeading = text.indexOf("Cc'd to you (1)");
		const copied = text.indexOf('### Copied');
		assert.ok(direct >= 0 && ccHeading > direct && copied > ccHeading, text);
	});
});

// ── Work marked for the main loop ──

const LANE = { lane: { name: 'think', checkout: '/lane', prompt: '' } };
const PAST = '2026-01-01T00:00:00.000Z';

async function withWork(fn) {
	await withTeam(async (dir, messaging) => {
		const adapters = { messaging, tasks: new FileTasksAdapter(dir, { messaging }), schedule: new FileScheduleAdapter(dir) };
		await fn(dir, adapters);
	});
}

test('a lane has no work for a member with only marked items; the main loop does', async () => {
	await withWork(async (dir, adapters) => {
		await adapters.tasks.addTodo('alice', { title: 'Click through', priority: 'pressing', mainLoop: true });
		await adapters.schedule.addEvent('bob', { title: 'Run the suite', time: PAST, mainLoop: true });
		for (const name of ['alice', 'bob']) {
			assert.equal(await memberHasWork(name, 'later', dir, adapters, LANE), false, name);
			assert.equal(await memberHasWork(name, 'pressing', dir, adapters), true, name);
		}
		// Without adapters the list is read directly.
		assert.equal(await memberHasWork('alice', 'later', dir, {}, LANE), false);
		assert.equal(await memberHasWork('alice', 'later', dir, {}), true);
	});
});

test('a lane runs a member with other work too, and its prompt and effort leave the marked items out', async () => {
	await withWork(async (dir, adapters) => {
		await adapters.tasks.addTodo('alice', { title: 'Click through', description: 'Open the page', priority: 'today', mainLoop: true, effort: 'max' });
		await adapters.tasks.addTodo('alice', { title: 'Write it up', priority: 'today' });
		await adapters.schedule.addEvent('alice', { title: 'Run the suite', description: 'Every last test', time: PAST, mainLoop: true });
		assert.equal(await memberHasWork('alice', 'today', dir, adapters, LANE), true);

		const base = { model: 'opus', effort: 'medium' };
		assert.equal((await resolveCycleSettings('alice', 'today', dir, adapters, base, LANE)).effort, 'medium');
		assert.equal((await resolveCycleSettings('alice', 'today', dir, adapters, base)).effort, 'max');

		const alice = { name: 'alice', title: 'A' };
		const inLane = (await buildCyclePrompt(alice, 'today', dir, adapters, LANE.lane)).prompt;
		assert.match(inLane, /\[today\] Write it up[^]*Not for this cycle:\n- Click through[^]*Not for this cycle:\n- Run the suite/);
		assert.doesNotMatch(inLane, /Open the page|Every last test/);
		const inMain = (await buildCyclePrompt(alice, 'today', dir, adapters)).prompt;
		assert.match(inMain, /\[main loop\] Click through[^]*Open the page[^]*\[main loop\][^]*Every last test/);
		assert.doesNotMatch(inMain, /Not for this cycle/);
	});
});

test("after a lane run, lanes leave a member with due marked work to the main loop, for a while", async () => {
	await withWork(async (dir, adapters) => {
		const now = Date.now();
		const turn = (name, at) => isMainLoopsTurn(dir, name, adapters, at);
		for (const name of ['alice', 'bob']) await adapters.tasks.addTodo(name, { title: 'Write', priority: 'today' });
		const { id } = await adapters.tasks.addTodo('alice', { title: 'Click', priority: 'today', mainLoop: true });
		assert.equal(await turn('alice', now), false, 'no lane has just run them');
		await noteLaneRun(dir, 'alice', now);
		await noteLaneRun(dir, 'bob', now);
		assert.equal(await turn('alice', now), true);
		assert.equal(await memberHasWork('alice', 'today', dir, adapters, LANE), false);
		assert.equal(await memberHasWork('alice', 'today', dir, adapters), true, 'the main loop is not held back');
		assert.equal(await turn('bob', now), false, 'nothing marked');
		assert.equal(await turn('alice', now + MAIN_TURN_MS), false, 'the main loop is busy: carry on in the lane');

		// The main loop served `today` just now, so it won't be back for it until the cadence has passed.
		const cadences = { pressing: 0, today: 10 * 60_000, thisWeek: 86_400_000, later: 86_400_000 };
		await saveSchedulerState(await ensureLogsDir(dir), { lastServedAt: { pressing: now, today: now, thisWeek: now, later: now }, cadences });
		assert.equal(await turn('alice', now + 9 * 60_000), false);
		assert.equal(await turn('alice', now + 10 * 60_000), true);
		await adapters.schedule.addEvent('bob', { title: 'Suite', time: PAST, mainLoop: true });
		assert.equal(await turn('bob', now), true, 'a due event is due at any priority');

		await adapters.tasks.updateTodo('alice', id, { mainLoop: false });
		assert.equal(await turn('alice', now + 10 * 60_000), false);
	});
});

const HEAVY = { lane: { name: 'app', checkout: '/lane', prompt: 'ONE BROWSER', heavy: true } };

test('a heavy lane runs only members with marked work, at its priority, and serves the rest of theirs too', async () => {
	await withWork(async (dir, adapters) => {
		await adapters.tasks.addTodo('alice', { title: 'Click through', description: 'Open the page', priority: 'today', mainLoop: true, effort: 'max' });
		await adapters.tasks.addTodo('alice', { title: 'Write it up', priority: 'pressing' });
		await adapters.schedule.addEvent('alice', { title: 'Look at the page', description: 'Every last corner', time: PAST, mainLoop: true });
		await adapters.tasks.addTodo('bob', { title: 'Write', priority: 'pressing' });
		const { id } = await adapters.tasks.addTodo('carol', { title: 'Click', priority: 'today', mainLoop: true });
		const has = (name, priority) => memberHasWork(name, priority, dir, adapters, HEAVY);
		assert.equal(await has('alice', 'pressing'), true, 'a due event is due at any priority');
		assert.equal(await has('bob', 'later'), false, 'nothing marked');
		assert.equal(await has('carol', 'pressing'), false);
		assert.equal(await has('carol', 'today'), true);
		await adapters.tasks.updateTodo('carol', id, { status: 'blocked' });
		assert.equal(await has('carol', 'later'), false);

		const base = { model: 'opus', effort: 'medium' };
		assert.equal((await resolveCycleSettings('alice', 'today', dir, adapters, base, HEAVY)).effort, 'max');
		const { prompt } = await buildCyclePrompt({ name: 'alice', title: 'A' }, 'today', dir, adapters, HEAVY.lane);
		for (const text of ['Write it up', '[main loop] Click through', 'Open the page', 'Every last corner']) assert.ok(prompt.includes(text), text);
		assert.doesNotMatch(prompt, /Not for this cycle/);
		assert.match(prompt, /this one may do work marked for the main loop[^]*Leave what it doesn't allow[^]*Don't mark it blocked[^]*ONE BROWSER/);
		assert.doesNotMatch(prompt, /is not for a lane/);
		const light = (await buildCyclePrompt({ name: 'alice', title: 'A' }, 'today', dir, adapters, LANE.lane)).prompt;
		assert.match(light, /is not for a lane/);
		assert.doesNotMatch(light, /this one may do/);
	});
});

test("the main loop's turn doesn't hold a heavy lane; its own cycle does, for a while, and starts a turn for the others", async () => {
	await withWork(async (dir, adapters) => {
		const now = Date.now();
		const heavy = (at) => heavyLaneHasWork(dir, 'alice', 'today', adapters, at);
		const held = (at) => isMainLoopsTurn(dir, 'alice', adapters, at);
		await adapters.tasks.addTodo('alice', { title: 'Run the suite', priority: 'today', mainLoop: true });
		await noteLaneRun(dir, 'alice', now, LANE.lane);
		assert.equal(await held(now), true);
		assert.equal(await heavy(now), true);

		const later = now + MAIN_TURN_MS;
		assert.equal(await held(later), false);
		await noteLaneRun(dir, 'alice', later, HEAVY.lane);
		assert.equal(await held(later), true, 'ordinary lanes keep off what the heavy one left');
		assert.equal(await heavy(later + HEAVY_GAP_MS - 1), false);
		assert.equal(await heavy(later + HEAVY_GAP_MS), true);
	});
});
