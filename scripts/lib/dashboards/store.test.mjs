import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeTeam } from './fixture.mjs';
import { getDashboard, readComponent, readDashboard, removePanel, setDashboard, setPanel } from './store.mjs';

const note = (text) => ({ type: 'markdown', text });

test('set_panel creates the dashboard, adds to the last section, and replaces in place', async (t) => {
	const { teamDir } = await makeTeam(t);
	assert.equal((await getDashboard(teamDir, 'Ada')).exists, false);
	assert.deepEqual(await setPanel(teamDir, 'Ada', { id: 'one', ...note('1') }), { added: true });
	await setDashboard(teamDir, 'Ada', { headline: 'Hi', status: 'ok', layout: [{ title: 'A', panels: ['one'] }, { title: 'B', panels: [] }] });
	await setPanel(teamDir, 'Ada', { id: 'two', ...note('2') });
	assert.deepEqual(await setPanel(teamDir, 'Ada', { id: 'one', ...note('1b') }), { added: false });
	const d = await getDashboard(teamDir, 'Ada');
	assert.deepEqual(d.layout, [{ title: 'A', panels: ['one'] }, { title: 'B', panels: ['two'] }]);
	assert.equal(d.panels.one.text, '1b');
	assert.equal(d.headline, 'Hi');
	assert.deepEqual(d.problems, []);

	await setDashboard(teamDir, 'Ada', { headline: null });
	assert.equal('headline' in (await getDashboard(teamDir, 'Ada')), false);
	assert.equal((await getDashboard(teamDir, 'Ada')).status, 'ok');

	await removePanel(teamDir, 'Ada', { id: 'two' });
	assert.deepEqual((await getDashboard(teamDir, 'Ada')).layout[1], { title: 'B', panels: [] });
	await assert.rejects(removePanel(teamDir, 'Ada', { id: 'two' }), { status: 404 });
	assert.deepEqual((await readdir(join(teamDir, 'members/Ada/dashboard/panels'))).sort(), ['one.json']);
});

test('a panel file no section lists still shows, in the last section', async (t) => {
	const { teamDir, dash } = await makeTeam(t);
	await dash('dashboard.json', { layout: [{ panels: [] }, { title: 'Last', panels: [] }] });
	await dash('panels/loose.json', note('x'));
	const d = await readDashboard(teamDir, 'Ada');
	assert.deepEqual(d.sections[1].panels, ['loose']);
});

test('nothing is written when the check fails', async (t) => {
	const { teamDir } = await makeTeam(t);
	await assert.rejects(setPanel(teamDir, 'Ada', { id: 'x', type: 'stats' }), /items is required/);
	await assert.rejects(setPanel(teamDir, 'Ada', { id: 'big', ...note('é'.repeat(39_000)) }), /over 64 KB/);
	await assert.rejects(setDashboard(teamDir, 'Ada', { status: 'green' }), /status must be one of/);
	assert.equal(existsSync(join(teamDir, 'members/Ada/dashboard')), false);
});

test('names that could leave the folder are refused', async (t) => {
	const { teamDir } = await makeTeam(t);
	await writeFile(join(teamDir, 'members/Ada/state.md'), 'private');
	for (const id of ['../x', '..', '.', 'a/b', 'a\\b', 'A', 'a.b', '', 'a\0b', '-a', 'x'.repeat(65), undefined, 3, ['a'], '%2e%2e']) {
		await assert.rejects(setPanel(teamDir, 'Ada', { id, ...note('x') }), { status: 400 }, String(id));
		await assert.rejects(removePanel(teamDir, 'Ada', { id }), { status: 400 }, String(id));
		await assert.rejects(readComponent(teamDir, 'Ada', id), { status: 400 }, String(id));
	}
	for (const member of ['../Ada', '..', 'Ada/..', '', '.logs', 'a\0']) {
		await assert.rejects(readDashboard(teamDir, member), { status: 400 }, member);
	}
	await assert.rejects(readDashboard(teamDir, 'Nobody'), { status: 404 });
});

test('symlinks are refused at every level, for reading and writing', async (t) => {
	const { teamDir, repoRoot, dash } = await makeTeam(t, ['Ada', 'Bob', 'Cat', 'Dee']);
	const secret = join(repoRoot, 'secret.json');
	await writeFile(secret, JSON.stringify(note('SECRET')));
	await writeFile(join(repoRoot, 'secret.html'), 'SECRET');

	// A link in place of a panel and a component.
	await dash('panels/ok.json', note('fine'));
	await mkdir(join(teamDir, 'members/Ada/dashboard/components'), { recursive: true });
	await symlink(secret, join(teamDir, 'members/Ada/dashboard/panels/evil.json'));
	await symlink(join(repoRoot, 'secret.html'), join(teamDir, 'members/Ada/dashboard/components/evil.html'));
	const d = await getDashboard(teamDir, 'Ada');
	assert.equal(JSON.stringify(d).includes('SECRET'), false);
	assert.match(d.problems.join('\n'), /panel evil: .*symbolic link/);
	assert.equal(d.panels.ok.text, 'fine');
	await assert.rejects(readComponent(teamDir, 'Ada', 'evil'), { status: 403 });
	// Writing over the link replaces the link, not what it points at.
	await setPanel(teamDir, 'Ada', { id: 'evil', ...note('mine') });
	assert.match(await readFile(secret, 'utf-8'), /SECRET/);
	assert.equal((await lstat(join(teamDir, 'members/Ada/dashboard/panels/evil.json'))).isSymbolicLink(), false);

	// A linked panels/ folder, a linked dashboard/ folder, a linked member folder.
	const outside = join(repoRoot, 'outside');
	await mkdir(join(outside, 'panels'), { recursive: true });
	await writeFile(join(outside, 'panels/p.json'), JSON.stringify(note('SECRET')));
	await mkdir(join(teamDir, 'members/Bob/dashboard'));
	await symlink(join(outside, 'panels'), join(teamDir, 'members/Bob/dashboard/panels'));
	await symlink(outside, join(teamDir, 'members/Cat/dashboard'));
	await symlink(join(teamDir, 'members/Dee'), join(teamDir, 'members/Eve'));
	for (const member of ['Bob', 'Cat', 'Eve']) {
		await assert.rejects(setPanel(teamDir, member, { id: 'new', ...note('x') }), { status: 403 }, member);
		await assert.rejects(readDashboard(teamDir, member), { status: 403 }, member);
	}
	assert.deepEqual(await readdir(join(outside, 'panels')), ['p.json']);
});

test('a folder, a pipe or an oversized file in place of a panel is only that panel’s error', async (t) => {
	const { teamDir, dash } = await makeTeam(t);
	const dir = join(teamDir, 'members/Ada/dashboard/panels');
	await dash('panels/ok.json', note('fine'));
	await mkdir(join(dir, 'folder.json'));
	execFileSync('mkfifo', [join(dir, 'pipe.json')]);
	await writeFile(join(dir, 'huge.json'), ' '.repeat(70_000));
	const { panels } = await readDashboard(teamDir, 'Ada');
	assert.match(panels.folder.error, /not a regular file/);
	assert.match(panels.pipe.error, /not a regular file/);
	assert.match(panels.huge.error, /limit is 64 KB/);
	assert.equal(panels.ok.error, undefined);
});

test('malformed files cost only themselves', async (t) => {
	const { teamDir, dash } = await makeTeam(t);
	await dash('dashboard.json', '{ "headline": ');
	await dash('panels/bad.json', '{ nope');
	await dash('panels/null.json', 'null');
	await dash('panels/odd.json', { type: 'stats', items: 'x' });
	await dash('panels/ok.json', note('fine'));
	const d = await getDashboard(teamDir, 'Ada');
	assert.equal(d.panels.ok.text, 'fine');
	assert.equal(d.problems.length, 4);
	// And a change won't quietly throw a broken dashboard.json away.
	await assert.rejects(setDashboard(teamDir, 'Ada', { status: 'ok' }), /Fix or delete/);
	await assert.rejects(setPanel(teamDir, 'Ada', { id: 'new', ...note('x') }), /Fix or delete/);
});

test('get_dashboard names a feed or component that is not there', async (t) => {
	const { teamDir, dash } = await makeTeam(t);
	await dash('dashboard.json', { status: { $worst: ['gone'] } });
	await dash('panels/a.json', { type: 'list', items: { $feed: 'missing' } });
	await dash('panels/b.json', { type: 'custom:nope' });
	await dash('feeds/real.sh', '# refresh: 5\necho 1');
	const d = await getDashboard(teamDir, 'Ada');
	assert.deepEqual(d.feeds, [{ name: 'real', kind: 'script', refresh: 15 }]);
	assert.match(d.problems.join('\n'), /"gone"[\s\S]*"missing"[\s\S]*components\/nope\.html/);
});
