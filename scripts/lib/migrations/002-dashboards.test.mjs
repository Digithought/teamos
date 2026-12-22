import assert from 'node:assert/strict';
import { copyFile, mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { test } from 'node:test';
import { makeTeam } from '../dashboards/fixture.mjs';
import { getDashboard } from '../dashboards/store.mjs';
import { describe, id, run } from './002-dashboards.mjs';

const MEMBERS = [
	{ name: 'Ada', type: 'ai', active: true },
	{ name: 'Bo', type: 'ai', active: true },
	{ name: 'Cam', type: 'ai', active: true },
	{ name: 'Nate', type: 'human', active: true },
	{ name: 'Monitor', type: 'system', active: true },
	{ name: 'clerk', type: 'ai', active: false },
	{ name: 'Ghost', type: 'ai', active: true },
];

/** Ada has a task already, Bo has nothing, Cam has built a dashboard, Ghost has no folder. */
async function team(t) {
	const made = await makeTeam(t, ['Ada', 'Bo', 'Cam', 'Nate', 'Monitor', 'clerk']);
	await made.write('members.json', { members: MEMBERS });
	await made.write('members/Ada/todo.json', { items: [{ id: 'one', title: 'Older task', priority: 'today' }] });
	await made.write('members/Cam/dashboard/panels/mine.json', { type: 'markdown', text: 'mine' });
	return made;
}

async function snapshot(dir) {
	const out = {};
	for (const e of await readdir(dir, { recursive: true, withFileTypes: true })) {
		const path = join(e.parentPath, e.name);
		out[relative(dir, path)] = e.isDirectory() ? null : await readFile(path, 'utf-8');
	}
	// Locks are taken and dropped by whoever writes a task list.
	return Object.fromEntries(Object.entries(out).filter(([path]) => !path.startsWith('.logs')));
}

/** What the migration runner passes in, recorded. */
function options(teamDir, { dryRun = false } = {}) {
	const lines = [];
	const backup = async (path) => {
		if (dryRun) return;
		const target = join(teamDir, 'archives', 'migrations', id, relative(teamDir, path));
		await mkdir(dirname(target), { recursive: true });
		await copyFile(path, target).catch((err) => assert.equal(err.code, 'ENOENT'));
	};
	return { teamDir, dryRun, log: (line) => lines.push(line), backup, lines };
}

const todos = async (teamDir, member) => JSON.parse(await readFile(join(teamDir, 'members', member, 'todo.json'), 'utf-8')).items;

test('a dry run says what it would do and writes nothing', async (t) => {
	const { teamDir } = await team(t);
	const before = await snapshot(teamDir);
	const opts = options(teamDir, { dryRun: true });
	await run(opts);
	assert.deepEqual(await snapshot(teamDir), before);
	assert.match(opts.lines.join('\n'), /^Ada: .*\nBo: .*\nGhost: skipped.*\n2 dashboard\(s\) would be started$/);
	assert.ok(describe);
});

test('active AI members without a dashboard get a starter and one task', async (t) => {
	const { teamDir } = await team(t);
	const before = await snapshot(teamDir);
	await run(options(teamDir));

	for (const member of ['Ada', 'Bo']) {
		const dash = await getDashboard(teamDir, member);
		assert.deepEqual(dash.problems, []);
		assert.deepEqual(dash.layout, [{ panels: ['starter'] }]);
		const added = (await todos(teamDir, member)).filter((i) => i.id !== 'one');
		assert.equal(added.length, 1);
		assert.equal(added[0].priority, 'later');
		assert.match(added[0].description, /agent-rules\/dashboard\.md/);
	}
	assert.equal((await todos(teamDir, 'Ada'))[0].title, 'Older task');

	// Ada's list is copied as it was; everyone else's files are untouched.
	const after = await snapshot(teamDir);
	assert.equal(after[`archives/migrations/${id}/members/Ada/todo.json`], before['members/Ada/todo.json']);
	const changed = Object.keys(after).filter((p) => after[p] !== before[p] && !p.startsWith('archives'));
	assert.ok(changed.every((p) => /^members\/(Ada|Bo)\//.test(p)), changed.join(', '));
});

test('a second run changes nothing', async (t) => {
	const { teamDir } = await team(t);
	await run(options(teamDir));
	const once = await snapshot(teamDir);
	const again = options(teamDir);
	await run(again);
	assert.deepEqual(await snapshot(teamDir), once);
	assert.equal(again.lines.at(-1), '0 dashboard(s) started');
});

test('a run that stopped between the task and the dashboard finishes without a second task', async (t) => {
	const { teamDir } = await team(t);
	await run(options(teamDir));
	await rm(join(teamDir, 'members/Ada/dashboard'), { recursive: true });
	await run(options(teamDir));
	assert.equal((await todos(teamDir, 'Ada')).length, 2);
	assert.ok((await getDashboard(teamDir, 'Ada')).exists);
});
