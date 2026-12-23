// The dashboard's own changes to the files the runner and agents change too.
// Needs ui/node_modules; run with `node --test ui/src/server/`.
import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { updateJson } from '../../../scripts/lib/lock.mjs';
import { serveTeam } from './fixture.mjs';

test('memos, projects and members: concurrent changes all land, from here and from another writer', async (t) => {
	const team = await serveTeam(t);
	const call = async (method, path, body) => {
		const res = await fetch(team.url + path, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
		return { status: res.status, body: await res.json() };
	};
	const read = async (file) => JSON.parse(await readFile(join(team.teamDir, file), 'utf-8'));
	const ten = Array.from({ length: 10 }, (_, i) => i);

	await Promise.all(
		ten.flatMap((i) => [
			call('POST', '/api/memos', { title: `m${i}`, content: 'x', importance: 'low', authorName: 'Nate' }),
			updateJson(team.teamDir, 'memos', join(team.teamDir, 'memos.json'), { items: [] }, (d) => { d.items.push({ title: `r${i}` }); }),
			call('POST', '/api/projects', { code: `P${i}`, name: 'p' }),
			call('POST', '/api/members', { name: `New${i}` }),
		]),
	);
	assert.equal((await read('memos.json')).items.length, 20);
	assert.equal((await read('projects.json')).projects.length, 10);
	assert.equal((await read('members.json')).members.length, 12);

	const { items } = await read('memos.json');
	const at = items.findIndex((m) => m.title === 'm3');
	const edit = { ...items[at], title: 'edited' };
	assert.equal((await call('PUT', `/api/memos/${at}`, { ...edit, postedAt: 'other' })).status, 409);
	assert.equal((await call('PUT', `/api/memos/${at}`, edit)).body.title, 'edited');
	assert.equal((await call('POST', `/api/memos/${at}/archive`)).status, 200);
	assert.equal((await read('memos.json')).items.length, 19);

	assert.equal((await call('PATCH', '/api/projects/P1', { status: 'completed' })).status, 200);
	assert.equal((await call('DELETE', '/api/projects/P2')).status, 200);
	assert.equal((await call('DELETE', '/api/projects/P2')).status, 404);
	const { projects } = await read('projects.json');
	assert.equal(projects.length, 9);
	assert.equal(projects.find((p) => p.code === 'P1').status, 'completed');

	assert.equal((await call('PATCH', '/api/members/New4/profile', { title: 'Four' })).status, 200);
	assert.equal((await call('DELETE', '/api/members/New5')).status, 200);
	const { members } = await read('members.json');
	assert.equal(members.length, 11);
	assert.equal(members.find((m) => m.name === 'New4').title, 'Four');
	await assert.rejects(access(join(team.teamDir, 'members', 'New5')));
});
