import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { callTool } from '../messaging/call-tool.testutil.mjs';
import { FileScheduleAdapter } from './file.mjs';

async function withAdapter(fn) {
	const dir = await mkdtemp(join(tmpdir(), 'teamos-schedule-'));
	try {
		await fn(new FileScheduleAdapter(dir));
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

test('systemKey survives a rename and cadence change via updateEvent', async () => {
	await withAdapter(async (adapter) => {
		const { id } = await adapter.addEvent('alice', {
			title: 'Daily Check-in',
			description: 'Daily check-in following the rules in teamos/agent-rules/daily-checkin.md.',
			time: '2026-04-15T09:00:00.000Z',
			recurrence: { frequency: 'daily', interval: 1 },
			systemKey: 'daily-checkin',
		});
		await adapter.updateEvent('alice', id, {
			title: 'Weekly Check-in',
			description: 'Weekly check-in, converted from daily — rules unchanged.',
			recurrence: { frequency: 'weekly', interval: 1 },
		});
		assert.equal(await adapter.hasEventWithSystemKey('alice', 'daily-checkin'), true);
	});
});

test('a legacy event with the canonical description is backfilled with its systemKey', async () => {
	await withAdapter(async (adapter) => {
		// No systemKey — mimics a file written before the field existed.
		await adapter.addEvent('bob', {
			title: 'Daily Check-in',
			description: 'Daily check-in following the rules in teamos/agent-rules/daily-checkin.md.',
			time: '2026-04-15T09:00:00.000Z',
			recurrence: { frequency: 'daily', interval: 1 },
		});
		assert.equal(await adapter.hasEventWithSystemKey('bob', 'daily-checkin'), true);
	});
});

test('a legacy event renamed in place is still backfilled as long as the description cites the rule file', async () => {
	await withAdapter(async (adapter) => {
		const { id } = await adapter.addEvent('carol', {
			title: 'Daily Check-in',
			description: 'Daily check-in following the rules in teamos/agent-rules/daily-checkin.md.',
			time: '2026-04-15T09:00:00.000Z',
			recurrence: { frequency: 'daily', interval: 1 },
		});
		// Simulates the pre-fix bug: a member customizes title + cadence (and
		// rewrites the description) but keeps citing the governing rule file.
		await adapter.updateEvent('carol', id, {
			title: 'Weekly Check-in',
			description:
				'Weekly check-in following the rules in teamos/agent-rules/daily-checkin.md. Converted from daily → weekly.',
			recurrence: { frequency: 'weekly', interval: 1 },
		});
		assert.equal(await adapter.hasEventWithSystemKey('carol', 'daily-checkin'), true);
	});
});

test('an unrelated event never matches a systemKey', async () => {
	await withAdapter(async (adapter) => {
		await adapter.addEvent('dana', { title: 'Team sync', time: '2026-04-15T09:00:00.000Z' });
		assert.equal(await adapter.hasEventWithSystemKey('dana', 'daily-checkin'), false);
	});
});

test('onTime is stored only when true, survives a recurrence, and update_event clears it', async () => {
	await withAdapter(async (adapter) => {
		const time = '2026-04-15T09:00:00.000Z';
		const { id } = await adapter.addEvent('dan', { title: 'Cut', time, recurrence: { frequency: 'daily', interval: 1 }, onTime: true });
		await adapter.addEvent('dan', { title: 'Plain', time, onTime: false });
		await adapter.acknowledgeDue('dan', new Date(time));
		let [event] = await adapter.listEvents('dan');
		assert.deepEqual([event.time, event.onTime], ['2026-04-16T09:00:00.000Z', true]);
		await adapter.updateEvent('dan', id, { title: 'Renamed' });
		[event] = await adapter.listEvents('dan');
		assert.equal(event.onTime, true, 'a patch that leaves it out leaves it');
		await adapter.updateEvent('dan', id, { onTime: false });
		[event] = await adapter.listEvents('dan');
		assert.equal('onTime' in event, false);
		await assert.rejects(adapter.updateEvent('dan', id, { onTime: 'yes' }), /true or false/);
	});
});

test('the add_event tool passes onTime through', async () => {
	await withAdapter(async (adapter) => {
		await callTool(adapter.teamDir, { TEAMOS_MEMBER_NAME: 'eve' }, 'add_event', {
			title: 'Cut',
			time: '2026-04-15T09:00:00.000Z',
			onTime: true,
		});
		assert.equal((await adapter.listEvents('eve'))[0]?.onTime, true);
	});
});

test('mainLoop survives a rewrite, a recurrence and the MCP tools; a lane neither counts nor clears such an event', async () => {
	await withAdapter(async (adapter) => {
		const time = '2026-04-15T09:00:00.000Z';
		const env = { TEAMOS_MEMBER_NAME: 'eve' };
		await callTool(adapter.teamDir, env, 'add_event', { title: 'Suite', time, mainLoop: true, recurrence: { frequency: 'daily', interval: 1 } });
		const [{ id }] = await adapter.listEvents('eve');
		const now = new Date(time);
		assert.equal(await adapter.hasDueEvents('eve', now), true);
		assert.equal(await adapter.hasDueEvents('eve', now, { mainLoop: false }), false);
		await adapter.acknowledgeDue('eve', now, { mainLoop: false });
		assert.equal((await adapter.listEvents('eve'))[0].time, time, 'still due');
		await adapter.acknowledgeDue('eve', now);
		await callTool(adapter.teamDir, env, 'update_event', { id, title: 'Whole suite' });
		let [event] = await adapter.listEvents('eve');
		assert.deepEqual([event.title, event.time, event.mainLoop], ['Whole suite', '2026-04-16T09:00:00.000Z', true]);
		await callTool(adapter.teamDir, env, 'update_event', { id, mainLoop: false });
		[event] = await adapter.listEvents('eve');
		assert.equal('mainLoop' in event, false);
		await assert.rejects(adapter.updateEvent('eve', id, { mainLoop: 'yes' }), /true or false/);
	});
});
