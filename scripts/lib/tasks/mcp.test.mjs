import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildCyclePrompt } from '../cycle.mjs';
import { callTool, request } from '../messaging/call-tool.testutil.mjs';
import { FileMessagingAdapter } from '../messaging/file.mjs';
import { cycleWorkItems, memberHasWork } from '../work-detection.mjs';
import { FileTasksAdapter } from './file.mjs';

const MEMBERS = [
	{ name: 'Nate', type: 'human' },
	{ name: 'Monitor', type: 'system' },
	{ name: 'Ada', type: 'ai' },
	{ name: 'Bo', type: 'ai' },
];
const ADA = { TEAMOS_MEMBER_NAME: 'Ada' };
const BO = { TEAMOS_MEMBER_NAME: 'Bo' };

async function withTeam(fn) {
	const dir = await mkdtemp(join(tmpdir(), 'teamos-tasks-mcp-'));
	await writeFile(join(dir, 'members.json'), JSON.stringify({ members: MEMBERS }), 'utf-8');
	const messaging = new FileMessagingAdapter(dir);
	const tasks = new FileTasksAdapter(dir, { messaging, push: async () => {} });
	try {
		await fn({ dir, messaging, tasks });
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

const question = {
	member: 'Nate',
	title: 'Drop the legacy importer?',
	priority: 'thisWeek',
	description: 'It is unused. I recommend dropping it.',
	default: 'Drop it',
	defaultBy: '2999-01-01',
};

const text = (res) => res.error?.message ?? res.result.content[0].text;
const ok = (res) => {
	assert.ok(!res.error && !res.result.isError, text(res));
	return text(res);
};
const refused = (res, pattern) => {
	assert.ok(res.error || res.result.isError, `expected a refusal, got ${text(res)}`);
	assert.match(text(res), pattern);
};

async function plantOverdue(dir) {
	await mkdir(join(dir, 'members', 'Nate'), { recursive: true });
	const item = { id: 'q1', title: 'Which region?', priority: 'later', from: 'Ada', default: 'Use us-west', defaultBy: '2020-01-01' };
	await writeFile(join(dir, 'members', 'Nate', 'todo.json'), JSON.stringify({ items: [item] }));
}

test('assign, answer and close through the MCP server; `from` is the caller, whatever the input says', async () => {
	await withTeam(async ({ dir, messaging, tasks }) => {
		const { id } = JSON.parse(ok(await callTool(dir, ADA, 'assign_todo', { ...question, from: 'Bo' })));
		const [item] = await tasks.listTodos('Nate');
		assert.equal(item.id, id);
		assert.equal(item.from, 'Ada');
		assert.deepEqual(JSON.parse(ok(await callTool(dir, ADA, 'list_assigned_todos', {}))).map((t) => t.id), [id]);

		const work = JSON.parse(ok(await callTool(dir, ADA, 'assign_todo', { member: 'Bo', title: 'Check the build', priority: 'today', description: 'It fails.' })));
		refused(await callTool(dir, BO, 'complete_todo', { id: work.id }), /Pass `answer`/);
		assert.match(ok(await callTool(dir, BO, 'complete_todo', { id: work.id, answer: 'Fixed.' })), /answer was sent as/);
		const [answer] = await messaging.listInbox('Ada');
		assert.equal(answer.from, 'Bo');

		refused(await callTool(dir, BO, 'close_assigned_todo', { member: 'Nate', id, outcome: 'withdrawn' }), /Ada assigned/);
		ok(await callTool(dir, ADA, 'close_assigned_todo', { member: 'Nate', id, outcome: 'answered' }));
		assert.deepEqual(await tasks.listTodos('Nate'), []);
	});
});

test('an agent cannot assign as someone else, or answer for a human', async () => {
	await withTeam(async ({ dir, tasks }) => {
		refused(await callTool(dir, ADA, 'assign_todo', { ...question, as: 'Bo' }), /You are Ada/);
		refused(await callTool(dir, {}, 'assign_todo', question), /Missing identity/);
		refused(await callTool(dir, {}, 'assign_todo', { ...question, member: 'Bo', as: 'Nate' }), /can't act as Nate/i);
		const { id } = JSON.parse(ok(await callTool(dir, {}, 'assign_todo', { ...question, as: 'Bo' })));
		refused(await callTool(dir, {}, 'complete_todo', { member: 'Nate', id, answer: 'Yes' }), /only Nate can answer/);
		refused(await callTool(dir, ADA, 'complete_todo', { member: 'Nate', id, answer: 'Yes' }), /You are|Ada/);
		assert.equal((await tasks.listTodos('Nate')).length, 1);
	});
});

test('the tool list offers no decide, and sending one names assign_todo', async () => {
	await withTeam(async ({ dir }) => {
		const { result } = await request(dir, ADA, 'tools/list', {});
		const byName = new Map(result.tools.map((t) => [t.name, t]));
		for (const name of ['send_message', 'supersede_message']) {
			const { properties } = byName.get(name).inputSchema;
			assert.deepEqual(properties.ask.enum, ['fyi']);
			assert.equal(properties.default, undefined);
		}
		for (const name of ['assign_todo', 'list_assigned_todos', 'close_assigned_todo']) assert.ok(byName.has(name), name);
		refused(
			await callTool(dir, ADA, 'send_message', { to: ['Nate'], subject: 'Q', body: 'b', ask: 'decide', default: 'x', defaultBy: '2999-01-01' }),
			/assign_todo/,
		);
	});
});

test('an overdue task wakes its asker at today, and its prompt says how to close it', async () => {
	await withTeam(async ({ dir, messaging, tasks }) => {
		const adapters = { messaging, tasks };
		assert.equal(await memberHasWork('Ada', 'later', dir, adapters), false);
		await plantOverdue(dir);
		assert.equal(await memberHasWork('Ada', 'pressing', dir, adapters), false);
		assert.equal(await memberHasWork('Ada', 'today', dir, adapters), true);
		assert.equal(await memberHasWork('Bo', 'today', dir, adapters), false);
		assert.deepEqual(await cycleWorkItems('Ada', 'today', dir, adapters), [{ source: 'overdue task "Which region?"' }]);

		const { prompt } = await buildCyclePrompt({ name: 'Ada' }, 'today', dir, adapters);
		const section = prompt.slice(prompt.indexOf('## Waiting on Others'), prompt.indexOf('## Due Events'));
		assert.match(section, /\*\*OVERDUE\*\* Nate: Which region\?/);
		assert.match(section, /outcome: "default-applied"/);
		assert.doesNotMatch((await buildCyclePrompt({ name: 'Bo' }, 'today', dir, adapters)).prompt, /## Waiting on Others/);
	});
});

test('a task that is not yet due is shown as waiting but wakes nobody', async () => {
	await withTeam(async ({ dir, messaging, tasks }) => {
		const adapters = { messaging, tasks };
		await tasks.assignTodo('Ada', question);
		assert.equal(await memberHasWork('Ada', 'later', dir, adapters), false);
		assert.match((await buildCyclePrompt({ name: 'Ada' }, 'today', dir, adapters)).prompt, /Nate: Drop the legacy importer\?/);
	});
});

test('mainLoop goes through add, update and assign, and the owner of an assigned item may change it', async () => {
	await withTeam(async ({ dir, tasks }) => {
		const { id } = JSON.parse(ok(await callTool(dir, BO, 'add_todo', { title: 'Click through', priority: 'today', mainLoop: true })));
		ok(await callTool(dir, BO, 'update_todo', { id, notes: 'half done' }));
		assert.equal((await tasks.listTodos('Bo'))[0].mainLoop, true, 'an update that leaves it out leaves it');
		ok(await callTool(dir, BO, 'update_todo', { id, mainLoop: false }));
		assert.equal('mainLoop' in (await tasks.listTodos('Bo'))[0], false);
		refused(await callTool(dir, BO, 'update_todo', { id, mainLoop: 'yes' }), /true or false/);
		ok(await callTool(dir, BO, 'complete_todo', { id }));

		const asked = JSON.parse(ok(await callTool(dir, ADA, 'assign_todo', { member: 'Bo', title: 'Run it', priority: 'today', description: 'All.', mainLoop: true })));
		assert.equal((await tasks.listTodos('Bo'))[0].mainLoop, true);
		ok(await callTool(dir, BO, 'update_todo', { id: asked.id, mainLoop: false }));
	});
});
