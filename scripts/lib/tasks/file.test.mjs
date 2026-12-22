import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { FileMessagingAdapter } from '../messaging/file.mjs';
import { defaultDeadline, isOverdue } from './deadline.mjs';
import { FileTasksAdapter, TaskError } from './file.mjs';

const MEMBERS = [
	{ name: 'Nate', type: 'human' },
	{ name: 'Monitor', type: 'system' },
	{ name: 'Ada', type: 'ai' },
	{ name: 'Bo', type: 'ai' },
	{ name: 'Old', type: 'ai', active: false },
];

async function withTeam(fn) {
	const dir = await mkdtemp(join(tmpdir(), 'teamos-tasks-'));
	await writeFile(join(dir, 'members.json'), JSON.stringify({ members: MEMBERS }), 'utf-8');
	const pushes = [];
	const messaging = new FileMessagingAdapter(dir);
	const tasks = new FileTasksAdapter(dir, { messaging, push: async (msg) => pushes.push(msg) });
	try {
		await fn({ dir, tasks, messaging, pushes });
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

const isoDate = (offsetDays) => new Date(Date.now() + offsetDays * 86400000).toISOString().slice(0, 10);

const question = (extra = {}) => ({
	member: 'Nate',
	title: 'Drop the legacy importer?',
	priority: 'thisWeek',
	description: 'Context... Options... I recommend dropping it.',
	default: 'Drop it',
	defaultBy: isoDate(3),
	...extra,
});

async function rejects(promise, pattern, status = 400) {
	await assert.rejects(promise, (err) => {
		assert.ok(err instanceof TaskError, `expected a TaskError, got ${err}`);
		assert.match(err.message, pattern);
		assert.equal(err.status, status);
		return true;
	});
}

/** Rewrite a stored item, for states the adapter won't create (a deadline in the past). */
async function editRaw(dir, member, id, patch) {
	const path = join(dir, 'members', member, 'todo.json');
	const data = JSON.parse(await readFile(path, 'utf-8'));
	Object.assign(data.items.find((i) => i.id === id), patch);
	await writeFile(path, JSON.stringify(data), 'utf-8');
}

const ids = (items) => items.map((i) => i.id);

test('an old list with none of the new fields still loads, and an item without an id gets one that sticks', async () => {
	await withTeam(async ({ dir, tasks }) => {
		await mkdir(join(dir, 'members', 'Ada'), { recursive: true });
		await writeFile(
			join(dir, 'members', 'Ada', 'todo.json'),
			JSON.stringify({ items: [{ id: 'old', title: 'Old', priority: 'later' }, { title: 'No id', priority: 'today', notes: 'n' }] }),
		);
		const first = await tasks.listTodos('Ada');
		assert.deepEqual(first.map((i) => i.title), ['No id', 'Old']);
		assert.deepEqual(await tasks.listTodos('Ada'), first);
		assert.deepEqual(await tasks.completeTodo('Ada', 'old'), {});
		assert.deepEqual((await tasks.listTodos('Ada')).map((i) => i.title), ['No id']);
	});
});

test('assign puts the whole question on the other list, from the caller', async () => {
	await withTeam(async ({ tasks, pushes }) => {
		// `from` in the input is ignored: identity comes from the caller.
		const { id } = await tasks.assignTodo('Ada', question({ title: 'Drop\nit?', projectCode: 'P1', from: 'Bo' }));
		const [item] = await tasks.listTodos('Nate');
		assert.equal(item.id, id);
		assert.equal(item.from, 'Ada');
		assert.equal(item.title, 'Drop it?');
		assert.equal(item.default, 'Drop it');
		assert.equal(item.defaultBy, isoDate(3));
		assert.equal(item.projectCode, 'P1');
		assert.ok(Date.parse(item.createdAt));
		assert.equal(pushes.length, 0);
		// Between agents there is nothing to default.
		await tasks.assignTodo('Ada', { member: 'Bo', title: 'Review it', priority: 'today', description: 'x' });
		// A human can assign to an agent.
		await tasks.assignTodo('Nate', { member: 'Bo', title: 'Look at this', priority: 'today', description: 'x' });
		assert.deepEqual((await tasks.listTodos('Bo')).map((i) => i.from), ['Ada', 'Nate']);
	});
});

test('assign refuses what it cannot deliver, saying how to fix it', async () => {
	await withTeam(async ({ tasks, messaging, pushes }) => {
		await rejects(tasks.assignTodo('Ada', question({ member: 'Ada' })), /your own list; use add_todo/);
		await rejects(tasks.assignTodo('Ada', question({ member: 'nate' })), /did you mean "Nate"/);
		await rejects(tasks.assignTodo('Ada', question({ member: 'Zed' })), /not in members.json \(known: Nate/);
		await rejects(tasks.assignTodo('Zed', question()), /the caller "Zed"/);
		await rejects(tasks.assignTodo('Ada', question({ member: 'Monitor' })), /reads nothing/);
		await rejects(tasks.assignTodo('Monitor', question()), /assigns nothing/, 403);
		await rejects(tasks.assignTodo('Ada', question({ title: ' ' })), /title is required/);
		await rejects(tasks.assignTodo('Ada', question({ priority: 'asap' })), /priority must be one of/);
		await rejects(tasks.assignTodo('Ada', question({ description: undefined })), /`description`, or pass the `messageId`[\s\S]*stands on its own/);
		await rejects(tasks.assignTodo('Ada', question({ description: undefined, messageId: 'nope' })), /nope not found/);
		await rejects(tasks.assignTodo('Ada', question({ messageId: '../../etc/x' })), /not found/);
		await rejects(tasks.assignTodo('Ada', question({ default: undefined })), /human member, needs `default`/);
		await rejects(tasks.assignTodo('Ada', question({ defaultBy: undefined })), /needs `defaultBy`/);
		await rejects(tasks.assignTodo('Ada', question({ defaultBy: 'next friday' })), /must be an ISO date/);
		await rejects(tasks.assignTodo('Ada', question({ defaultBy: isoDate(-1) })), /already passed/);
		await rejects(tasks.assignTodo('Ada', question({ default: 'x'.repeat(301) })), /one line/);
		await rejects(tasks.assignTodo('Ada', question({ urgent: 'yes' })), /urgent must be true or left out[\s\S]*only they can do or approve/);
		await rejects(tasks.assignTodo('Ada', question({ member: 'Bo', urgent: true })), /only for a human member/);
		assert.deepEqual(await tasks.listTodos('Nate'), []);
		assert.equal(pushes.length, 0);
		const { id } = await messaging.sendMessage({ from: 'Ada', to: ['Bo'], subject: 's', body: 'b' });
		await tasks.assignTodo('Ada', { member: 'Bo', title: 'See message', priority: 'today', messageId: id });
	});
});

test('an urgent task pages once with its title, and a failed page does not lose the task', async () => {
	await withTeam(async ({ dir, tasks, pushes }) => {
		const { id } = await tasks.assignTodo('Ada', question({ urgent: true }));
		assert.deepEqual(pushes, [{ id, from: 'Ada', to: ['Nate'], subject: 'Drop the legacy importer?', ask: 'decide', urgent: true }]);
		assert.equal((await tasks.listTodos('Nate'))[0].urgent, true);
		const failing = new FileTasksAdapter(dir, { push: async () => { throw new Error('offline'); } });
		await failing.assignTodo('Ada', question({ urgent: true }));
		assert.equal((await tasks.listTodos('Nate')).length, 2);
	});
});

test('completing an assigned task sends the answer, naming the task and its default, then removes it', async () => {
	await withTeam(async ({ tasks, messaging }) => {
		const { id } = await tasks.assignTodo('Ada', question());
		await rejects(tasks.completeTodo('Nate', id), /Ada assigned this item[\s\S]*`answer`/);
		await rejects(tasks.completeTodo('Nate', id, { answer: '  ' }), /`answer`/);
		await rejects(tasks.completeTodo('Nate', id, { answer: 'x', by: 'Ada' }), /only Nate can answer/, 403);
		await rejects(tasks.removeTodo('Nate', id), /Ada is waiting/);
		const { messageId } = await tasks.completeTodo('Nate', id, { answer: 'Keep it.' });
		assert.deepEqual(await tasks.listTodos('Nate'), []);
		assert.deepEqual(ids(await messaging.listInbox('Ada')), [messageId]);
		const msg = await messaging.readMessage(messageId);
		assert.equal(msg.subject, 'Answer: Drop the legacy importer?');
		assert.match(msg.body, /^\s*Keep it\.\n\n---\nAnswers the task "Drop the legacy importer\?" \(.*\)\. Its default was: Drop it/);
		await rejects(tasks.completeTodo('Nate', id, { answer: 'x' }), /not in Nate's todo list/, 404);
	});
});

test("the answer replies to the task's message, and leaves other tasks on that message open", async () => {
	await withTeam(async ({ dir, tasks, messaging }) => {
		const { id: m } = await messaging.sendMessage({ from: 'Ada', to: ['Nate'], subject: 'Three questions', body: 'x', ask: 'fyi' });
		const one = await tasks.assignTodo('Ada', question({ title: 'One?', messageId: m }));
		const two = await tasks.assignTodo('Ada', question({ title: 'Two?', messageId: m }));
		const { messageId } = await tasks.completeTodo('Nate', one.id, { answer: 'Yes.' });
		assert.equal((await messaging.readMessage(messageId)).replyTo, m);
		assert.deepEqual(ids(await tasks.listTodos('Nate')), [two.id]);
		// The message was deleted since: the answer still gets through.
		await rm(join(dir, 'messages', `${m}.md`));
		const late = await tasks.completeTodo('Nate', two.id, { answer: 'No.' });
		assert.equal((await messaging.readMessage(late.messageId)).subject, 'Answer: Two?');
	});
});

test('an answer to a human lands in their inbox, not the FYI digest', async () => {
	await withTeam(async ({ tasks, messaging }) => {
		const { id } = await tasks.assignTodo('Nate', { member: 'Bo', title: 'Which one?', priority: 'today', description: 'x' });
		const { messageId } = await tasks.completeTodo('Bo', id, { answer: 'The second.' });
		assert.deepEqual(ids(await messaging.listInbox('Nate')), [messageId]);
	});
});

test('if the answer cannot be sent the task stays', async () => {
	await withTeam(async ({ dir, tasks }) => {
		const { id } = await tasks.assignTodo('Ada', question());
		const broken = new FileTasksAdapter(dir, {
			messaging: { sendMessage: async () => { throw new Error('disk full'); }, readMessage: async () => ({}) },
		});
		await assert.rejects(broken.completeTodo('Nate', id, { answer: 'Keep it.' }), /disk full/);
		assert.deepEqual(ids(await tasks.listTodos('Nate')), [id]);
	});
});

test('two answers at once send one message', async () => {
	await withTeam(async ({ dir, tasks, messaging }) => {
		const { id } = await tasks.assignTodo('Ada', question());
		const other = new FileTasksAdapter(dir);
		const results = await Promise.allSettled([
			tasks.completeTodo('Nate', id, { answer: 'Yes' }),
			other.completeTodo('Nate', id, { answer: 'Yes' }),
		]);
		assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
		assert.equal((await messaging.listInbox('Ada')).length, 1);
	});
});

test('a task from someone who has left the team can still be finished', async () => {
	await withTeam(async ({ dir, tasks }) => {
		const { id } = await tasks.assignTodo('Bo', question());
		await writeFile(join(dir, 'members.json'), JSON.stringify({ members: MEMBERS.filter((m) => m.name !== 'Bo') }));
		assert.deepEqual(await tasks.completeTodo('Nate', id, { answer: 'Yes' }), {});
		assert.deepEqual(await tasks.listTodos('Nate'), []);
	});
});

test('the owner may re-prioritise an assigned task but not rewrite it', async () => {
	await withTeam(async ({ tasks }) => {
		const { id } = await tasks.assignTodo('Ada', question());
		await tasks.updateTodo('Nate', id, { priority: 'pressing', notes: 'ask Bo first' });
		const [item] = await tasks.listTodos('Nate');
		assert.equal(item.priority, 'pressing');
		assert.equal(item.from, 'Ada');
		assert.equal(item.default, 'Drop it');
		for (const patch of [{ from: 'Bo' }, { default: 'x' }, { defaultBy: isoDate(9) }, { messageId: 'x' }]) {
			await rejects(tasks.updateTodo('Nate', id, patch), /can't be changed/);
		}
		await rejects(tasks.updateTodo('Nate', id, { title: 'Other' }), /Ada assigned this item/);
	});
});

test('list_assigned: open items on other lists, overdue first', async () => {
	await withTeam(async ({ dir, tasks }) => {
		const soon = await tasks.assignTodo('Ada', question({ title: 'Soon' }));
		const late = await tasks.assignTodo('Ada', question({ title: 'Late', defaultBy: isoDate(9) }));
		const none = await tasks.assignTodo('Ada', { member: 'Bo', title: 'No default', priority: 'today', description: 'x' });
		await tasks.assignTodo('Bo', question({ title: "Bo's" }));
		await tasks.addTodo('Ada', { title: 'Own', priority: 'today' });
		await editRaw(dir, 'Nate', late.id, { defaultBy: isoDate(-2) });
		const list = await tasks.listAssignedTodos('Ada');
		assert.deepEqual(ids(list), [late.id, soon.id, none.id]);
		assert.deepEqual(list.map((i) => [i.member, i.overdue]), [['Nate', true], ['Nate', false], ['Bo', false]]);
	});
});

test('close: only the asker, a default only once due, and the owner hears about it as an FYI', async () => {
	await withTeam(async ({ dir, tasks, messaging }) => {
		const { id } = await tasks.assignTodo('Ada', question());
		const close = (from, extra) => tasks.closeAssignedTodo(from, { member: 'Nate', id, ...extra });
		await rejects(close('Bo', { outcome: 'withdrawn' }), /Ada assigned/, 403);
		await rejects(close('Ada', { outcome: 'done' }), /outcome must be one of/);
		await rejects(close('Ada', { outcome: 'default-applied', note: 'Did it' }), /not due until after/);
		await editRaw(dir, 'Nate', id, { defaultBy: isoDate(-2) });
		await rejects(close('Ada', { outcome: 'default-applied' }), /`note` is required/);
		const { messageId } = await close('Ada', { outcome: 'default-applied', note: 'Dropped it in abc123.' });
		assert.deepEqual(await tasks.listTodos('Nate'), []);
		assert.deepEqual(await messaging.listInbox('Nate'), []);
		assert.deepEqual(ids(await messaging.listArchives('Nate')), [messageId]);
		const note = await messaging.readMessage(messageId);
		assert.equal(note.ask, 'fyi');
		assert.match(note.body, /Dropped it in abc123\./);
	});
});

test('close: an answer given in chat sends nothing; a withdrawal is told when it says why', async () => {
	await withTeam(async ({ tasks, messaging }) => {
		const a = await tasks.assignTodo('Ada', question());
		assert.deepEqual(await tasks.closeAssignedTodo('Ada', { member: 'Nate', id: a.id, outcome: 'answered', note: 'He said keep it.' }), {});
		const b = await tasks.assignTodo('Ada', question());
		await tasks.closeAssignedTodo('Ada', { member: 'Nate', id: b.id, outcome: 'withdrawn', note: 'The importer is already gone.' });
		assert.deepEqual(await tasks.listTodos('Nate'), []);
		assert.equal((await messaging.listArchives('Nate')).length, 1);
		const own = await tasks.addTodo('Nate', { title: 'Mine', priority: 'later' });
		await rejects(tasks.closeAssignedTodo('Ada', { member: 'Nate', id: own.id, outcome: 'withdrawn' }), /nobody assigned/, 403);
		await rejects(tasks.closeAssignedTodo('Ada', { member: '../x', id: own.id, outcome: 'withdrawn' }), /not a member/);
	});
});

test('a list that is not valid JSON is never written over', async () => {
	await withTeam(async ({ dir, tasks }) => {
		const path = join(dir, 'members', 'Ada', 'todo.json');
		await mkdir(join(dir, 'members', 'Ada'), { recursive: true });
		await writeFile(path, '{ "items": [ oops', 'utf-8');
		await assert.rejects(tasks.listTodos('Ada'), /not a valid todo list/, 'its owner must not be told it is empty');
		await assert.rejects(tasks.addTodo('Ada', { title: 'x', priority: 'later' }), /not a valid todo list/);
		assert.equal(await readFile(path, 'utf-8'), '{ "items": [ oops');
	});
});

test("a broken list or item costs nobody else their view, and what isn't an item is kept", async () => {
	await withTeam(async ({ dir, tasks }) => {
		const { id } = await tasks.assignTodo('Ada', question());
		const path = join(dir, 'members', 'Nate', 'todo.json');
		const { items } = JSON.parse(await readFile(path, 'utf-8'));
		await writeFile(path, JSON.stringify({ items: [null, 'call Pat', ...items, { title: 'No id' }] }), 'utf-8');
		await mkdir(join(dir, 'members', 'Bo'), { recursive: true });
		await writeFile(join(dir, 'members', 'Bo', 'todo.json'), 'oops', 'utf-8');
		const before = await readFile(path, 'utf-8');

		assert.deepEqual(ids(await tasks.listAssignedTodos('Ada')), [id]);
		assert.equal(await readFile(path, 'utf-8'), before, 'looking at a list does not rewrite it');
		assert.equal(await tasks.hasActionableTodos('Nate', 'later'), true);
		assert.equal((await tasks.listTodos('Nate')).length, 2);
		await tasks.completeTodo('Nate', id, { answer: 'Yes' });
		assert.deepEqual(JSON.parse(await readFile(path, 'utf-8')).items.filter((i) => !i?.id), [null, 'call Pat']);
	});
});

test('an overdue task can be closed when its owner has left, or it names no default', async () => {
	await withTeam(async ({ dir, tasks, messaging }) => {
		const due = async (extra) => {
			const { id } = await tasks.assignTodo('Ada', question());
			await editRaw(dir, 'Nate', id, { defaultBy: isoDate(-2), ...extra });
			return { member: 'Nate', id, outcome: 'default-applied', note: 'Dropped it.' };
		};
		const { messageId } = await tasks.closeAssignedTodo('Ada', await due({ default: undefined }));
		assert.ok(messageId);
		const left = await due();
		await writeFile(join(dir, 'members.json'), JSON.stringify({ members: MEMBERS.filter((m) => m.name !== 'Nate') }));
		assert.deepEqual(await tasks.closeAssignedTodo('Ada', left), {});
		assert.deepEqual(await tasks.listAssignedTodos('Ada'), []);
		assert.equal((await messaging.listArchives('Nate')).length, 1);
	});
});

test('nothing is assigned to a member who is not active', async () => {
	await withTeam(async ({ tasks }) => {
		await rejects(tasks.assignTodo('Ada', { member: 'Old', title: 'x', priority: 'today', description: 'x' }), /Old is not active/);
	});
});

test('many processes changing one list at once lose nothing and leave nothing behind', async () => {
	await withTeam(async ({ dir, tasks }) => {
		const seed = await Promise.all(Array.from({ length: 5 }, (_, i) => tasks.addTodo('Bo', { title: `seed ${i}`, priority: 'later' })));
		const url = pathToFileURL(new URL('./file.mjs', import.meta.url).pathname).href;
		const script = `
			const { FileTasksAdapter } = await import(${JSON.stringify(url)});
			const [dir, n, seed] = process.argv.slice(1);
			const tasks = new FileTasksAdapter(dir);
			for (let i = 0; i < 10; i++) await tasks.assignTodo('Ada', { member: 'Bo', title: n + '.' + i, priority: 'today', description: 'x' });
			await tasks.completeTodo('Bo', seed);`;
		const run = promisify(execFile);
		await Promise.all(seed.map(({ id }, n) => run(process.execPath, ['--input-type=module', '-e', script, dir, String(n), id])));
		const items = await tasks.listTodos('Bo');
		assert.equal(items.length, 50);
		assert.equal(new Set(items.map((i) => i.title)).size, 50);
		assert.deepEqual(await readdir(join(dir, 'members', 'Bo')), ['todo.json']);
		assert.deepEqual(await readdir(join(dir, '.logs', 'locks')), []);
	});
});

test('defaultDeadline: a bare date runs to the end of the day, UTC', () => {
	assert.equal(defaultDeadline('2026-11-20'), Date.parse('2026-11-20T23:59:59.999Z'));
	assert.equal(defaultDeadline('2026-11-20T17:00:00Z'), Date.parse('2026-11-20T17:00:00Z'));
	assert.ok(Number.isNaN(defaultDeadline('soon')));
	assert.equal(isOverdue({ defaultBy: '2026-11-20' }, Date.parse('2026-11-20T23:00:00Z')), false);
	assert.equal(isOverdue({ defaultBy: '2026-11-20' }, Date.parse('2026-11-21T00:00:00Z')), true);
	assert.equal(isOverdue({}), false);
});
