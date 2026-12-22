import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { FileTasksAdapter } from '../tasks/file.mjs';
import { FileMessagingAdapter, MessageValidationError } from './file.mjs';

// Nate is the human; Ada and Bo are agents.
async function withTeam(fn) {
	const dir = await mkdtemp(join(tmpdir(), 'teamos-ask-'));
	const members = [
		{ name: 'Nate', type: 'human' },
		{ name: 'Ada', type: 'ai' },
		{ name: 'Bo', type: 'ai' },
	];
	await writeFile(join(dir, 'members.json'), JSON.stringify({ members }), 'utf-8');
	try {
		await fn(new FileMessagingAdapter(dir), dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

const isoDate = (offsetDays) => new Date(Date.now() + offsetDays * 86400000).toISOString().slice(0, 10);
const FUTURE = isoDate(3);

let legacySeq = 0;

/**
 * Store a `decide`, the way a question was put before questions were tasks.
 * Sending one is refused now, but real teams still have open ones.
 */
async function storeDecide(dir, { from = 'Ada', to = ['Nate'], cc, subject = 'Drop the legacy importer?', defaultBy = FUTURE, extra = [] } = {}) {
	const id = `2026-11-01T00-00-00.000Z-d${String(legacySeq++).padStart(3, '0')}`;
	const lines = [`id: ${id}`, `from: ${from}`, `to: [${to.join(', ')}]`];
	if (cc) lines.push(`cc: [${cc.join(', ')}]`);
	lines.push(`subject: ${subject}`, 'sentAt: 2026-11-01T00:00:00.000Z', 'ask: decide', 'default: Drop it', `defaultBy: ${defaultBy}`, ...extra);
	await mkdir(join(dir, 'messages'), { recursive: true });
	await writeFile(join(dir, 'messages', `${id}.md`), `---\n${lines.join('\n')}\n---\n\nContext... Options... I recommend dropping it.\n`, 'utf-8');
	for (const member of [...to, ...(cc ?? [])]) {
		const path = join(dir, 'members', member, 'inbox.json');
		await mkdir(join(dir, 'members', member), { recursive: true });
		const items = await readFile(path, 'utf-8').then((raw) => JSON.parse(raw).items, () => []);
		await writeFile(path, JSON.stringify({ items: [...items, id] }), 'utf-8');
	}
	return id;
}

const task = (extra = {}) => ({
	member: 'Nate',
	title: 'Drop the legacy importer?',
	priority: 'thisWeek',
	description: 'Context... Options... I recommend dropping it.',
	default: 'Drop it',
	defaultBy: FUTURE,
	...extra,
});

async function rejects(promise, pattern) {
	await assert.rejects(promise, (err) => {
		assert.ok(err instanceof MessageValidationError, `expected a MessageValidationError, got ${err}`);
		assert.equal(err.status, 400);
		assert.match(err.message, pattern);
		return true;
	});
}

test('an initiated message to a human without ask is refused, saying how to fix it', async () => {
	await withTeam(async (adapter) => {
		await rejects(
			adapter.sendMessage({ from: 'Ada', to: ['Nate'], subject: 'Status', body: 'All green' }),
			/Nate is a human member[\s\S]*assign_todo[\s\S]*ask: "fyi"/,
		);
		// Cc counts too.
		await rejects(
			adapter.sendMessage({ from: 'Ada', to: ['Bo'], cc: ['Nate'], subject: 'Status', body: 'All green' }),
			/human member/,
		);
		assert.deepEqual(await adapter.listInbox('Nate'), []);
		assert.deepEqual(await adapter.listInbox('Bo'), []);
	});
});

test('an unknown ask value is refused', async () => {
	await withTeam(async (adapter) => {
		await rejects(
			adapter.sendMessage({ from: 'Ada', to: ['Nate'], subject: 's', body: 'b', ask: 'urgent' }),
			/ask must be "fyi" or left out/,
		);
	});
});

test('a decide is refused on send and supersede, naming assign_todo and its fields', async () => {
	await withTeam(async (adapter, dir) => {
		const question = { from: 'Ada', to: ['Nate'], subject: 'Drop it?', body: 'b', ask: 'decide', default: 'Drop it', defaultBy: FUTURE };
		const names = /assign_todo\(\{ member, title, description, priority, default, defaultBy \}\)[\s\S]*urgent: true/;
		await rejects(adapter.sendMessage(question), names);
		const prev = await storeDecide(dir);
		await rejects(adapter.supersedeMessage({ ...question, supersedes: [prev] }), names);
		// The fields that went with it belong to the task too.
		await rejects(adapter.sendMessage({ ...question, ask: 'fyi' }), /`default`, `defaultBy` belong on a task[\s\S]*assign_todo/);
		await rejects(adapter.sendMessage({ from: 'Ada', to: ['Bo'], subject: 's', body: 'b', urgent: true }), /`urgent` belongs on a task/);
		assert.deepEqual((await adapter.listInbox('Nate')).map((m) => m.id), [prev]);
	});
});

test('an fyi skips the human inbox but reaches agent inboxes', async () => {
	await withTeam(async (adapter) => {
		const { id } = await adapter.sendMessage({
			from: 'Ada',
			to: ['Nate', 'Bo'],
			subject: 'Shipped 1.4',
			body: 'done',
			ask: 'fyi',
		});
		assert.deepEqual(await adapter.listInbox('Nate'), []);
		assert.deepEqual(
			(await adapter.listArchives('Nate')).map((m) => m.id),
			[id],
		);
		assert.deepEqual(
			(await adapter.listInbox('Bo')).map((m) => m.id),
			[id],
		);
	});
});

test('replies, agent-to-agent mail and the human own mail need no ask', async () => {
	await withTeam(async (adapter, dir) => {
		const q = await storeDecide(dir);
		const { id: r1 } = await adapter.sendMessage({ from: 'Nate', to: ['Ada'], replyTo: q, body: 'Why not keep it?' });
		await adapter.sendMessage({ from: 'Ada', to: ['Nate'], replyTo: r1, body: 'It has no users.' });
		await adapter.sendMessage({ from: 'Ada', to: ['Bo'], subject: 'Pairing', body: 'later?' });
		await adapter.sendMessage({ from: 'Nate', to: ['Ada'], subject: 'New idea', body: 'hmm' });
		// Mail without a roster (test harnesses, legacy teams) is not checked either.
	});
	const dir = await mkdtemp(join(tmpdir(), 'teamos-ask-'));
	try {
		await new FileMessagingAdapter(dir).sendMessage({ from: 'a', to: ['b'], subject: 's', body: 'b' });
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test('a human reply anywhere down the thread resolves the decide and files it', async () => {
	await withTeam(async (adapter, dir) => {
		const q = await storeDecide(dir);
		const { id: follow } = await adapter.sendMessage({ from: 'Ada', to: ['Nate'], replyTo: q, body: 'One more detail.' });
		const { id: answer } = await adapter.sendMessage({ from: 'Nate', to: ['Ada'], replyTo: follow, body: 'Keep it.' });
		const msg = await adapter.readMessage(q);
		assert.equal(msg.resolvedBy, answer);
		assert.equal(msg.resolution, 'answered');
		assert.ok(msg.resolvedAt);
		// The question left the inbox; the follow-up reply is still there.
		assert.deepEqual(
			(await adapter.listInbox('Nate')).map((m) => m.id),
			[follow],
		);
		assert.ok((await adapter.listArchives('Nate')).some((m) => m.id === q));
	});
});

test('resolves: the sender may close an overdue decide; it is filed quietly and threads under it', async () => {
	await withTeam(async (adapter, dir) => {
		const q = await storeDecide(dir, { defaultBy: isoDate(-2) });
		const { id } = await adapter.sendMessage({ from: 'Ada', to: ['Nate'], body: 'Applied the default.', resolves: q });
		const note = await adapter.readMessage(id);
		assert.equal(note.replyTo, q);
		assert.equal(note.subject, 'Re: Drop the legacy importer?');
		assert.equal(note.resolves, q);
		const closed = await adapter.readMessage(q);
		assert.equal(closed.resolvedBy, id);
		assert.equal(closed.resolution, 'default-applied');
		assert.deepEqual(await adapter.listInbox('Nate'), []);
		await rejects(
			adapter.sendMessage({ from: 'Ada', to: ['Nate'], body: 'again', resolves: q }),
			/already resolved/,
		);
	});
});

test('resolves is refused before defaultBy, from someone else, or on a non-decide', async () => {
	await withTeam(async (adapter, dir) => {
		const early = await storeDecide(dir);
		await rejects(
			adapter.sendMessage({ from: 'Ada', to: ['Nate'], body: 'x', resolves: early }),
			/not due until after/,
		);
		const late = await storeDecide(dir, { defaultBy: isoDate(-2) });
		await rejects(adapter.sendMessage({ from: 'Bo', to: ['Nate'], body: 'x', resolves: late }), /only the sender/);
		const { id: plain } = await adapter.sendMessage({ from: 'Ada', to: ['Bo'], subject: 's', body: 'b' });
		await rejects(adapter.sendMessage({ from: 'Ada', to: ['Bo'], body: 'x', resolves: plain }), /not an ask/);
		await rejects(adapter.sendMessage({ from: 'Ada', to: ['Bo'], body: 'x', resolves: 'nope' }), /not found/);
	});
});

test('supersedeMessage enforces ask the same way and carries it', async () => {
	await withTeam(async (adapter, dir) => {
		const first = await storeDecide(dir);
		await rejects(
			adapter.supersedeMessage({ from: 'Ada', supersedes: [first], to: ['Nate'], body: 'v2' }),
			/human member/,
		);
		const { id } = await adapter.supersedeMessage({
			from: 'Ada',
			supersedes: [first],
			to: ['Nate'],
			body: 'Never mind, moot.',
			ask: 'fyi',
		});
		assert.equal((await adapter.readMessage(id)).ask, 'fyi');
		// The superseded question left the inbox and the fyi skipped it.
		assert.deepEqual(await adapter.listInbox('Nate'), []);
	});
});

test('legacy messages without ask still load as untagged', async () => {
	await withTeam(async (adapter, dir) => {
		await adapter.sendMessage({ from: 'Ada', to: ['Bo'], subject: 's', body: 'b' });
		const legacy = '2026-01-01T00-00-00.000Z-old0';
		await writeFile(
			join(dir, 'messages', `${legacy}.md`),
			`---\nid: ${legacy}\nfrom: Ada\nto: [Nate]\nsubject: Old status\nsentAt: 2026-01-01T00:00:00.000Z\n---\n\nhello\n`,
			'utf-8',
		);
		await mkdir(join(dir, 'members', 'Nate'), { recursive: true });
		await writeFile(join(dir, 'members', 'Nate', 'inbox.json'), JSON.stringify({ items: [legacy] }), 'utf-8');
		const [entry] = await adapter.listInbox('Nate');
		assert.equal(entry.id, legacy);
		assert.equal(entry.ask, undefined);
		assert.equal((await adapter.readMessage(legacy)).ask, undefined);
	});
});

test('a reply that adds a human who was not on the parent counts as initiated', async () => {
	await withTeam(async (adapter) => {
		const { id: parent } = await adapter.sendMessage({ from: 'Ada', to: ['Bo'], subject: 'Pairing', body: 'later?' });
		await rejects(
			adapter.sendMessage({ from: 'Bo', to: ['Ada'], cc: ['Nate'], replyTo: parent, body: 'sure' }),
			/Nate is a human member not on the message you are replying to[\s\S]*counts as starting one/,
		);
		const { id } = await adapter.sendMessage({ from: 'Bo', to: ['Ada'], cc: ['Nate'], replyTo: parent, body: 'fyi', ask: 'fyi' });
		assert.deepEqual(await adapter.listInbox('Nate'), []);
		assert.equal((await adapter.readMessage(id)).ask, 'fyi');
	});
});

test('a reply to a human already on the parent stays exempt, as from, to or cc', async () => {
	await withTeam(async (adapter) => {
		const { id: fromNate } = await adapter.sendMessage({ from: 'Nate', to: ['Ada'], subject: 'Idea', body: 'hmm' });
		await adapter.sendMessage({ from: 'Ada', to: ['Nate'], replyTo: fromNate, body: 'ok' });
		const { id: ccNate } = await adapter.sendMessage({ from: 'Ada', to: ['Bo'], cc: ['Nate'], subject: 'Ship', body: 'x', ask: 'fyi' });
		await adapter.sendMessage({ from: 'Bo', to: ['Ada', 'Nate'], replyTo: ccNate, body: 'done' });
	});
});

test('a reply to a parent that cannot be read treats every human as new', async () => {
	await withTeam(async (adapter) => {
		await rejects(
			adapter.sendMessage({ from: 'Ada', to: ['Nate'], replyTo: '2026-01-01T00-00-00.000Z-gone', subject: 's', body: 'x' }),
			/counts as starting one/,
		);
	});
});

// ─── Tasks linked to a message ────────────────────────────────────────────────

const titles = async (tasks, member) => (await tasks.listTodos(member)).map((t) => t.title);

test("a human's reply down the thread closes the task linked to it, and only that one", async () => {
	await withTeam(async (adapter, dir) => {
		const tasks = new FileTasksAdapter(dir, { messaging: adapter });
		const { id: ask } = await adapter.sendMessage({ from: 'Ada', to: ['Nate'], subject: 'Importer', body: 'Details', ask: 'fyi' });
		await tasks.assignTodo('Ada', task({ messageId: ask }));
		await tasks.assignTodo('Bo', task({ title: 'Bo asks about it too', messageId: ask }));
		await tasks.assignTodo('Ada', task({ title: 'Unlinked' }));
		await tasks.addTodo('Nate', { title: 'My own', priority: 'later' });

		// A follow-up from the asker is not an answer.
		const { id: follow } = await adapter.sendMessage({ from: 'Ada', to: ['Nate'], replyTo: ask, body: 'One more detail.' });
		assert.equal((await tasks.listTodos('Nate')).length, 4);
		await adapter.sendMessage({ from: 'Nate', to: ['Ada'], replyTo: follow, body: 'Keep it.' });
		assert.deepEqual(await titles(tasks, 'Nate'), ['Bo asks about it too', 'Unlinked', 'My own']);
	});
});

test('a reply to someone else in the thread leaves the task open', async () => {
	await withTeam(async (adapter, dir) => {
		const tasks = new FileTasksAdapter(dir, { messaging: adapter });
		const { id: ask } = await adapter.sendMessage({ from: 'Ada', to: ['Nate', 'Bo'], subject: 'Importer', body: 'x', ask: 'fyi' });
		await tasks.assignTodo('Ada', task({ messageId: ask }));
		await adapter.sendMessage({ from: 'Nate', to: ['Bo'], replyTo: ask, body: 'What do you think?' });
		assert.equal((await tasks.listTodos('Nate')).length, 1);
	});
});

test('answering a stored decide, by reply or by its task, closes both', async () => {
	await withTeam(async (adapter, dir) => {
		const tasks = new FileTasksAdapter(dir, { messaging: adapter });
		const byReply = await storeDecide(dir);
		await tasks.assignTodo('Ada', task({ messageId: byReply }));
		await adapter.sendMessage({ from: 'Nate', to: ['Ada'], replyTo: byReply, body: 'Keep it.' });
		assert.deepEqual(await tasks.listTodos('Nate'), []);

		const byTask = await storeDecide(dir);
		const { id } = await tasks.assignTodo('Ada', task({ messageId: byTask }));
		const { messageId } = await tasks.completeTodo('Nate', id, { answer: 'Drop it.' });
		const closed = await adapter.readMessage(byTask);
		assert.equal(closed.resolvedBy, messageId);
		assert.equal(closed.resolution, 'answered');
		assert.deepEqual(await tasks.listTodos('Nate'), []);
		assert.deepEqual(await adapter.listInbox('Nate'), []);
	});
});

test('closing a decide in any way takes its task off every human it was put to', async () => {
	await withTeam(async (adapter, dir) => {
		const tasks = new FileTasksAdapter(dir, { messaging: adapter });
		const put = async (defaultBy) => {
			const q = await storeDecide(dir, { defaultBy });
			// As the migration leaves them: overdue ones become tasks too.
			const { id } = await tasks.assignTodo('Ada', task({ messageId: q }));
			const path = join(dir, 'members', 'Nate', 'todo.json');
			const data = JSON.parse(await readFile(path, 'utf-8'));
			data.items.find((i) => i.id === id).defaultBy = defaultBy;
			await writeFile(path, JSON.stringify(data), 'utf-8');
			return { q, id };
		};
		const resolved = await put(isoDate(-2));
		await adapter.sendMessage({ from: 'Ada', to: ['Nate'], body: 'Applied.', resolves: resolved.q });
		assert.deepEqual(await tasks.listTodos('Nate'), []);

		const superseded = await put(FUTURE);
		await adapter.supersedeMessage({ from: 'Ada', supersedes: [superseded.q], to: ['Nate'], body: 'Moot.', ask: 'fyi' });
		assert.deepEqual(await tasks.listTodos('Nate'), []);

		const overdue = await put(isoDate(-2));
		const { messageId } = await tasks.closeAssignedTodo('Ada', { member: 'Nate', id: overdue.id, outcome: 'default-applied', note: 'Dropped it.' });
		const closed = await adapter.readMessage(overdue.q);
		assert.equal(closed.resolution, 'default-applied');
		assert.equal(closed.resolvedBy, messageId);
		assert.deepEqual(await adapter.listInbox('Nate'), []);

		const withdrawn = await put(FUTURE);
		await tasks.closeAssignedTodo('Ada', { member: 'Nate', id: withdrawn.id, outcome: 'withdrawn' });
		assert.equal((await adapter.readMessage(withdrawn.q)).resolution, 'withdrawn');
	});
});

test('superseding a linked message points its task at the new one', async () => {
	await withTeam(async (adapter, dir) => {
		const tasks = new FileTasksAdapter(dir, { messaging: adapter });
		const { id: v1 } = await adapter.sendMessage({ from: 'Ada', to: ['Nate'], subject: 'Importer', body: 'v1', ask: 'fyi' });
		await tasks.assignTodo('Ada', task({ messageId: v1 }));
		const { id: v2 } = await adapter.supersedeMessage({ from: 'Ada', supersedes: [v1], to: ['Nate'], body: 'v2', ask: 'fyi' });
		assert.equal((await tasks.listTodos('Nate'))[0].messageId, v2);
	});
});
