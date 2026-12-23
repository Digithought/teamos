import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { closeRun, openRun, takeNotes } from '../../../scripts/lib/notes/store.mjs';
import { serveTeam } from './fixture.mjs';

test('the notes API over a real server', async (t) => {
	const team = await serveTeam(t);
	const call = async (path, options) => {
		const res = await fetch(team.url + path, options);
		return { status: res.status, body: await res.json() };
	};
	const post = (body, headers = {}) =>
		call('/api/members/Ada/notes', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
	const get = () => call('/api/members/Ada/notes');

	assert.deepEqual(await get(), { status: 200, body: { run: null, notes: [], missed: [] } });
	assert.equal((await post({ from: 'Nate', text: 'x', runId: 'Ada.today.x' })).status, 409);

	const logFile = await team.write('.logs/Ada.today.2026-01-01T00-00-00-000Z.log', 'Started\n');
	const run = await openRun(team.teamDir, { member: 'Ada', priority: 'today', logFile });
	const shown = (await get()).body.run;
	assert.equal(shown.id, run.id);
	assert.equal(shown.live, true);

	// The note goes to the run the page was showing, from a person, or nowhere.
	const good = { from: 'Nate', text: 'Wrap up', runId: run.id, wrapUp: true };
	assert.equal((await post({ ...good, runId: undefined })).status, 400);
	assert.equal((await post({ ...good, runId: 'Ada.today.earlier' })).status, 409);
	assert.equal((await post({ ...good, from: 'Ada' })).status, 403);
	assert.equal((await post({ ...good, text: '' })).status, 400);
	assert.equal((await post(good, { Origin: 'null', 'Sec-Fetch-Site': 'cross-site' })).status, 403);
	assert.equal((await call('/api/members/Nobody/notes')).status, 404);
	assert.equal((await call('/api/members/..%2fAda/notes')).status, 404);
	assert.deepEqual((await get()).body.notes, []);

	const sent = await post(good);
	assert.equal(sent.status, 200);
	assert.equal(sent.body.status, 'waiting');
	assert.equal(sent.body.wrapUp, true);
	takeNotes(run.dir, 'after Bash');
	assert.deepEqual((await get()).body.notes.map((n) => [n.text, n.status, n.during]), [['Wrap up', 'delivered', 'after Bash']]);

	await post({ ...good, text: 'Too late' });
	await closeRun(run);
	const after = (await get()).body;
	assert.equal(after.run.live, false);
	assert.deepEqual(after.notes.map((n) => n.status), ['delivered', 'undelivered']);
	assert.equal((await post(good)).status, 409);
	await writeFile(join(run.dir, 'run.json'), 'oops');
	assert.deepEqual(await get(), { status: 200, body: { run: null, notes: [], missed: [] } });
});
