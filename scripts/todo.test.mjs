import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { FileMessagingAdapter } from './lib/messaging/file.mjs';

const CLI = join(dirname(fileURLToPath(import.meta.url)), 'todo.mjs');

async function withTeam(fn) {
	const root = await mkdtemp(join(tmpdir(), 'teamos-todo-cli-'));
	const dir = join(root, 'team');
	const members = [
		{ name: 'Nate', type: 'human' },
		{ name: 'Ada', type: 'ai' },
	];
	for (const m of members) await mkdir(join(dir, 'members', m.name), { recursive: true });
	await writeFile(join(dir, 'members.json'), JSON.stringify({ members }), 'utf-8');
	const run = (args, input = '', env = {}) =>
		new Promise((resolve) => {
			const child = spawn(process.execPath, [CLI, ...args], { env: { PATH: process.env.PATH, TEAMOS_TEAM_DIR: dir, ...env } });
			let [stdout, stderr] = ['', ''];
			child.stdout.on('data', (d) => (stdout += d));
			child.stderr.on('data', (d) => (stderr += d));
			child.on('close', (code) => resolve({ code, stdout, stderr }));
			child.stdin.end(input);
		});
	try {
		await fn({ dir, run });
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

test('assign, list, complete and close from the command line', async () => {
	await withTeam(async ({ dir, run }) => {
		const ask = ['assign', '--as', 'Ada', '--to', 'Nate', '--title', 'Ship it?', '--priority', 'today', '--default', 'Ship', '--default-by', '2999-01-01'];
		const first = JSON.parse((await run([...ask, '--json'], 'It is ready.')).stdout);
		const [item] = JSON.parse((await run(['list', '--as', 'Nate', '--json'])).stdout);
		assert.equal(item.id, first.id);
		assert.equal(item.from, 'Ada');
		assert.equal(item.description, 'It is ready.');
		assert.match((await run(['list', '--as', 'Ada', '--assigned'])).stdout, /Ship it\?[\s\S]*on: Nate/);

		const empty = await run(['complete', '--as', 'Nate', first.id]);
		assert.equal(empty.code, 1);
		assert.match(empty.stderr, /answer/);
		assert.equal((await run(['complete', '--as', 'Nate', first.id], 'Yes, ship.')).code, 0);
		const [mail] = await new FileMessagingAdapter(dir).listInbox('Ada');
		assert.equal(mail.subject, 'Answer: Ship it?');

		const second = (await run(ask, 'Again.')).stdout.trim();
		assert.equal((await run(['close', '--as', 'Ada', '--on', 'Nate', second, '--outcome', 'withdrawn'])).code, 0);
		assert.equal((await run(['list', '--as', 'Nate'])).stdout.trim(), 'Nothing.');
	});
});

test('assign --main-loop marks the item, and list shows it', async () => {
	await withTeam(async ({ run }) => {
		const args = ['assign', '--as', 'Nate', '--to', 'Ada', '--title', 'Click through', '--priority', 'today'];
		assert.equal((await run([...args, '--main-loop'], 'The new page.')).code, 0);
		assert.equal((await run(args, 'The old page.')).code, 0);
		const items = JSON.parse((await run(['list', '--as', 'Ada', '--json'])).stdout);
		assert.deepEqual(items.map((i) => i.mainLoop), [true, undefined]);
		assert.match((await run(['list', '--as', 'Ada'])).stdout, /\[today\] \[main loop\] Click through/);
	});
});

test('mistakes exit 1 and say what is missing', async () => {
	await withTeam(async ({ run }) => {
		for (const [args, pattern] of [
			[[], /Usage/],
			[['shout', '--as', 'Ada'], /Unknown command/],
			[['list'], /--as is required/],
			[['list', '--as', 'Nobody'], /no directory/],
			[['assign', '--as', 'Ada', '--to', 'Nate', '--title', 'Q', '--priority', 'today'], /description/],
			[['list', '--as', 'Ada', '--bogus'], /bogus[\s\S]*Usage/],
		]) {
			const res = await run(args);
			assert.equal(res.code, 1, args.join(' '));
			assert.match(res.stderr, pattern);
		}
		const agent = await run(['list', '--as', 'Nate'], '', { TEAMOS_MEMBER_NAME: 'Ada' });
		assert.equal(agent.code, 1);
		assert.match(agent.stderr, /You are Ada/);
	});
});
