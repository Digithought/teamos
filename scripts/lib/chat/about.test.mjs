import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { FileMessagingAdapter } from '../messaging/file.mjs';
import { FileTasksAdapter } from '../tasks/file.mjs';
import { ChatSessions } from './session.mjs';

const MEMBERS = [
	{ name: 'Nate', type: 'human' },
	{ name: 'Pat', type: 'human' },
	{ name: 'Monitor', type: 'system' },
	{ name: 'Ada', type: 'ai', title: 'Engineer' },
	{ name: 'Bo', type: 'ai' },
];

/** Answers every turn "ok" and appends the prompt it was given to prompts.txt. */
const STUB = `#!/usr/bin/env node
const fs = require('node:fs');
const file = process.argv[process.argv.indexOf('--append-system-prompt-file') + 1];
fs.appendFileSync(process.env.PROMPTS, fs.readFileSync(file, 'utf-8') + '\\n<<TASK>>\\n' + process.argv.at(-1) + '\\n=====\\n');
process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: 'ok' }) + '\\n');
`;

async function withChat(fn) {
	const dir = await mkdtemp(join(tmpdir(), 'teamos-about-'));
	const teamDir = join(dir, 'team');
	const bin = join(dir, 'bin');
	await mkdir(join(teamDir, 'members'), { recursive: true });
	await mkdir(bin);
	await writeFile(join(teamDir, 'members.json'), JSON.stringify({ members: MEMBERS }), 'utf-8');
	await writeFile(join(bin, 'claude'), STUB, 'utf-8');
	await chmod(join(bin, 'claude'), 0o755);
	const messaging = new FileMessagingAdapter(teamDir);
	const tasks = new FileTasksAdapter(teamDir, { messaging, push: async () => {} });
	const prompts = join(dir, 'prompts.txt');
	const reopen = () =>
		new ChatSessions({
			teamDir,
			repoRoot: dir,
			adapters: { messaging, tasks },
			config: { chat: { env: { PATH: `${bin}:${process.env.PATH}`, PROMPTS: prompts } } },
		});
	const runs = async () => (await readFile(prompts, 'utf-8')).split('\n=====\n').filter(Boolean);
	try {
		await fn({ chat: reopen(), reopen, messaging, tasks, runs });
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

const ask = (tasks, extra = {}) =>
	tasks.assignTodo('Ada', {
		member: 'Nate',
		title: 'Drop the importer?',
		priority: 'today',
		description: 'It has two users left. I recommend dropping it.',
		default: 'Drop it',
		defaultBy: '2999-01-01',
		...extra,
	});

test('about a message: the chat is with its sender, who gets the whole message as context', async () => {
	await withChat(async ({ chat, messaging, runs }) => {
		const { id } = await messaging.sendMessage({ from: 'Ada', to: ['Nate'], subject: 'Parser plan', body: 'Rewrite it in\ntwo passes.', ask: 'fyi' });
		const session = await chat.create({ human: 'Nate', about: { messageId: id } });
		assert.equal(session.member, 'Ada');
		assert.deepEqual(session.transcript, [], 'nothing is put in the human’s mouth');

		const [shown] = chat.summarize(session).about;
		assert.equal(shown.title, 'Parser plan');
		assert.equal(shown.messageId, id);
		assert.equal(shown.text, undefined, 'the browser gets no copy of the prompt text');

		await chat.turn(session.id, 'why two?');
		const [prompt] = await runs();
		const section = prompt.slice(prompt.indexOf('## What This Chat Is About'), prompt.indexOf('## Conversation So Far'));
		assert.match(section, /Rewrite it in\ntwo passes\./);
		assert.match(section, /They have not typed any of it/);
		assert.match(prompt, /<<TASK>>\nNate says:\n\nwhy two\?/);
	});
});

test('about an assigned task: the chat is with its asker, who is told how to close it', async () => {
	await withChat(async ({ chat, tasks, messaging, runs }) => {
		const { id: messageId } = await messaging.sendMessage({ from: 'Nate', to: ['Ada'], subject: 'Importer', body: 'What about the importer?' });
		const { id } = await ask(tasks, { messageId });
		const session = await chat.create({ human: 'Nate', about: { member: 'Nate', todoId: id } });
		assert.equal(session.member, 'Ada');
		await chat.turn(session.id, 'who are the two?');
		const [prompt] = await runs();
		assert.match(prompt, /### Task on Nate's list: Drop the importer\?/);
		assert.match(prompt, /It has two users left/);
		assert.match(prompt, /with no answer by 2999-01-01: Drop it/);
		assert.match(prompt, /What about the importer\?/, 'the linked message comes along');
		assert.match(prompt, new RegExp(`close_assigned_todo\\(\\{ member: "Nate", id: "${id}", outcome: "answered" \\}\\)`));

		// The member does what it was told, and the human's list is clear.
		await tasks.closeAssignedTodo('Ada', { member: 'Nate', id, outcome: 'answered' });
		assert.deepEqual(await tasks.listTodos('Nate'), []);
		await chat.end(session.id);
		await chat.settled();
		assert.match((await runs()).at(-1), /Tasks you assigned.*close_assigned_todo/);
	});
});

test('about a message that is also a task names the task', async () => {
	await withChat(async ({ chat, tasks, messaging }) => {
		const { id: messageId } = await messaging.sendMessage({ from: 'Ada', to: ['Nate'], subject: 'Importer', body: 'Details.', ask: 'fyi' });
		const { id } = await ask(tasks, { messageId });
		const session = await chat.create({ human: 'Nate', about: { messageId } });
		assert.match(session.about[0].text, new RegExp(`also a task on Nate's list.*${id}`));
	});
});

test('about a task nobody assigned: the chat is with its owner', async () => {
	await withChat(async ({ chat, tasks }) => {
		const { id } = await tasks.addTodo('Bo', { title: 'Tidy the docs', priority: 'later' });
		const session = await chat.create({ human: 'Nate', about: { member: 'Bo', todoId: id } });
		assert.equal(session.member, 'Bo');
		assert.match(session.about[0].text, /finish it with `complete_todo`/);
	});
});

test('about something with no AI member behind it is refused', async () => {
	await withChat(async ({ chat, tasks, messaging }) => {
		const own = await messaging.sendMessage({ from: 'Nate', to: ['Ada'], subject: 'x', body: 'x' });
		const pats = await messaging.sendMessage({ from: 'Pat', to: ['Nate'], subject: 'x', body: 'x' });
		const mine = await tasks.addTodo('Nate', { title: 'Buy milk', priority: 'later' });
		const { id: asked } = await ask(tasks);
		const refused = async (args, status, pattern) =>
			assert.rejects(chat.create({ human: 'Nate', ...args }), (err) => err.status === status && pattern.test(err.message));
		await refused({ about: { messageId: own.id } }, 400, /your own/);
		await refused({ about: { messageId: pats.id } }, 400, /Pat is a human member/);
		await refused({ about: { member: 'Nate', todoId: mine.id } }, 400, /your own/);
		await refused({ about: { messageId: 'gone' } }, 404, /not found/);
		await refused({ about: { messageId: '../members' } }, 400, /not a message id/);
		await refused({ about: { member: 'Nate', todoId: 'gone' } }, 404, /no longer on Nate's list/);
		await refused({ about: {} }, 400, /about needs/);
		await refused({ member: 'Bo', about: { member: 'Nate', todoId: asked } }, 400, /question for Ada, not Bo/);
		assert.equal(chat.sessions.size, 0);
	});
});

test('an open chat takes the item on, once, and keeps it over a restart and a continuation', async () => {
	await withChat(async ({ chat, reopen, tasks, messaging, runs }) => {
		const open = await chat.create({ member: 'Ada', human: 'Nate' });
		await chat.turn(open.id, 'hello');
		const { id } = await ask(tasks);
		const { id: messageId } = await messaging.sendMessage({ from: 'Ada', to: ['Nate'], subject: 'Parser plan', body: 'Two passes.', ask: 'fyi' });
		assert.equal((await chat.create({ human: 'Nate', about: { member: 'Nate', todoId: id } })).id, open.id);
		await chat.create({ human: 'Nate', about: { messageId } });
		await chat.create({ human: 'Nate', about: { member: 'Nate', todoId: id } });
		const titles = (s) => s.about.map((a) => a.title);
		assert.deepEqual(titles(open), ['Parser plan', 'Drop the importer?'], 'pressed again, it moves to the end');
		await chat.settled();

		const later = reopen();
		await later.ready();
		assert.deepEqual(titles(later.find('Ada')), titles(open));
		await later.turn(open.id, 'about that');
		assert.match((await runs()).at(-1), /on the items below; the last is the newest/);

		const { messageId: filed } = await later.end(open.id);
		assert.match((await messaging.readMessage(filed)).body, /It was opened on: "Parser plan" \(message /);
		assert.equal((await tasks.listTodos('Nate')).length, 1, 'filing the chat is not an answer to the task');
		assert.equal(later.gone(open.id).about, undefined);
		await later.settled();

		const next = await later.create({ member: 'Ada', human: 'Nate', continueFrom: open.id });
		assert.deepEqual(titles(next), titles(open));

		// A task put to the human after the first part points at its record. Filing the second
		// part replies to that record, but it is still not an answer.
		await ask(tasks, { messageId: filed, title: 'Second question' });
		await later.turn(next.id, 'something else');
		await later.end(next.id);
		await later.settled();
		assert.equal((await tasks.listTodos('Nate')).length, 2);
	});
});

test("another human's open chat is not joined", async () => {
	await withChat(async ({ chat, tasks }) => {
		const open = await chat.create({ member: 'Ada', human: 'Pat' });
		const { id } = await ask(tasks);
		await assert.rejects(chat.create({ human: 'Nate', about: { member: 'Nate', todoId: id } }), (err) => err.status === 409 && /Pat has a chat open with Ada/.test(err.message));
		assert.deepEqual(open.about, []);
	});
});
