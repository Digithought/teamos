import assert from 'node:assert/strict';
import test from 'node:test';
import { parseLog } from './logs.ts';
import { visibleNotes } from './notes.ts';

test('a note in a log is its own block, and the log goes on after it', () => {
	const log = `[TOOL:Bash] {}\n\n[NOTE] from Nate, sent T1, delivered T2 (after Bash)\n    Wrap up\n      now\n\n  > done\n\n[NOTE] from Nate, sent T3, not delivered, the cycle ended first\n    Late\n`;
	const blocks = parseLog(log, { fromStart: false });
	assert.deepEqual(
		blocks.map((b) => [b.kind, b.text, b.bad]),
		[['tool', '{}', undefined], ['note', 'Wrap up\n  now', false], ['output', 'done', undefined], ['note', 'Late', true]],
	);
	assert.equal(blocks[1].label, 'from Nate, sent T1, delivered T2 (after Bash)');
});

test('the page shows all notes while the cycle runs, then the missed ones for an hour', () => {
	const now = Date.parse('2026-01-01T12:00:00Z');
	const notes = [{ id: 'a', status: 'delivered', sentAt: '2026-01-01T11:00:00Z' }, { id: 'b', status: 'undelivered', sentAt: '2026-01-01T11:50:00Z' }];
	const ids = (run) => visibleNotes({ run, notes, missed: [{ id: 'm' }] }, now).map((n) => n.id);
	assert.deepEqual(ids({ live: true }), ['m', 'a', 'b']);
	assert.deepEqual(ids({ live: false, endedAt: '2026-01-01T11:55:00Z' }), ['m', 'b']);
	assert.deepEqual(ids({ live: false, endedAt: '2026-01-01T10:00:00Z' }), ['m']);
	assert.deepEqual(visibleNotes({ run: null, notes: [], missed: [] }, now), []);
});
