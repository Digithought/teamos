import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { makeTeam } from './fixture.mjs';

const SERVER = join(fileURLToPath(import.meta.url), '../../messaging/mcp-server.mjs');

/** A running teamos-tools server for `member`; `call` resolves to `{ text }` or `{ refused }`. */
function toolsFor(t, teamDir, member) {
	const child = spawn(process.execPath, [SERVER], {
		env: { PATH: process.env.PATH, TEAMOS_TEAM_DIR: teamDir, ...(member ? { TEAMOS_MEMBER_NAME: member } : {}) },
		stdio: ['pipe', 'pipe', 'inherit'],
	});
	t.after(() => child.kill());
	const waiting = new Map();
	createInterface({ input: child.stdout }).on('line', (line) => {
		const msg = JSON.parse(line);
		waiting.get(msg.id)?.(msg);
	});
	let id = 0;
	const rpc = (method, params) =>
		new Promise((resolve) => {
			waiting.set(++id, resolve);
			child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
		});
	return {
		list: async () => (await rpc('tools/list', {})).result.tools,
		call: async (name, args = {}) => {
			const { result, error } = await rpc('tools/call', { name, arguments: args });
			if (error) return { refused: error.message };
			const text = result.content[0].text;
			return result.isError ? { refused: text } : { text };
		},
	};
}

test('a member builds, changes and reads its dashboard with the tools', async (t) => {
	const { teamDir } = await makeTeam(t);
	const ada = toolsFor(t, teamDir, 'Ada');
	assert.equal((await ada.list()).filter((tool) => /dashboard|panel/.test(tool.name)).length, 4);

	assert.equal(JSON.parse((await ada.call('get_dashboard')).text).exists, false);
	assert.equal((await ada.call('set_dashboard', { headline: 'All well', status: 'ok' })).text, 'Saved');
	const panel = { id: 'launch', type: 'project', title: 'Launch', status: 'watch', next: 'Ask Bo' };
	assert.equal((await ada.call('set_panel', panel)).text, 'Added panel launch');
	assert.equal((await ada.call('set_panel', { ...panel, next: 'Ship' })).text, 'Replaced panel launch');

	const file = JSON.parse(await readFile(join(teamDir, 'members/Ada/dashboard/panels/launch.json'), 'utf-8'));
	assert.deepEqual(file, { type: 'project', title: 'Launch', status: 'watch', next: 'Ship' });
	const read = JSON.parse((await ada.call('get_dashboard')).text);
	assert.equal(read.headline, 'All well');
	assert.deepEqual(read.layout, [{ panels: ['launch'] }]);
	assert.deepEqual(read.problems, []);

	assert.equal((await ada.call('remove_panel', { id: 'launch' })).text, 'Removed panel launch');
	assert.match((await ada.call('remove_panel', { id: 'launch' })).refused, /There is no panel "launch"/);
});

test('a mistake is refused with what to fix, and nothing is written', async (t) => {
	const { teamDir } = await makeTeam(t);
	const ada = toolsFor(t, teamDir, 'Ada');
	assert.match((await ada.call('set_panel', { id: 'x', type: 'gauge' })).refused, /type must be one of stats, meter/);
	assert.match((await ada.call('set_panel', { id: '../../Bo/profile', type: 'markdown', text: 'x' })).refused, /Panel id/);
	assert.match((await ada.call('set_panel', { id: 'x', type: 'links', items: [{ label: 'a', url: 'javascript:1' }] })).refused, /items\[0\]\.url/);
	assert.match((await ada.call('set_dashboard', { status: 'fine' })).refused, /status must be one of ok, watch, trouble/);
	assert.equal(JSON.parse((await ada.call('get_dashboard')).text).exists, false);
});

test("nobody writes another member's dashboard, the clerk included", async (t) => {
	const { teamDir } = await makeTeam(t, ['Ada', 'Bo', 'clerk']);
	const panel = { member: 'Ada', id: 'x', type: 'markdown', text: 'hello' };
	for (const who of ['Bo', 'clerk']) {
		const tools = toolsFor(t, teamDir, who);
		assert.match((await tools.call('set_panel', panel)).refused, new RegExp(`You are ${who}`));
		assert.match((await tools.call('set_dashboard', { member: 'Ada', headline: 'x' })).refused, new RegExp(`You are ${who}`));
		assert.match((await tools.call('remove_panel', { member: 'Ada', id: 'x' })).refused, new RegExp(`You are ${who}`));
	}
	// An agent outside the loop (no identity set) names the member it is.
	const outside = toolsFor(t, teamDir, null);
	assert.equal((await outside.call('set_panel', panel)).text, 'Added panel x');
});

test('changes sent all at once each land', async (t) => {
	const { teamDir } = await makeTeam(t);
	const ada = toolsFor(t, teamDir, 'Ada');
	const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
	await Promise.all([
		...ids.map((id) => ada.call('set_panel', { id, type: 'markdown', text: id })),
		ada.call('set_dashboard', { headline: 'Busy' }),
	]);
	const read = JSON.parse(await readFile(join(teamDir, 'members/Ada/dashboard/dashboard.json'), 'utf-8'));
	assert.equal(read.headline, 'Busy');
	assert.deepEqual(read.layout, [{ panels: ids }]);
});
