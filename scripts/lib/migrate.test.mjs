import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { FileMessagingAdapter } from './messaging/file.mjs';
import { latestVersion, readVersion, runMigrations } from './migrate.mjs';
import { run as decidesToTasks } from './migrations/001-decides-to-tasks.mjs';
import { FileTasksAdapter } from './tasks/file.mjs';

const exec = promisify(execFile);
const TEAMOS_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

async function withDir(fn) {
	const dir = await mkdtemp(join(tmpdir(), 'teamos-migrate-'));
	try {
		await fn(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

/** Every file under `dir` with its contents, to prove what did and didn't change. */
async function snapshot(dir) {
	const out = {};
	for (const e of await readdir(dir, { recursive: true, withFileTypes: true })) {
		const path = join(e.parentPath, e.name);
		out[path.slice(dir.length + 1)] = e.isDirectory() ? null : await readFile(path, 'utf-8');
	}
	return out;
}

const quiet = () => {};

// ─── The runner ───────────────────────────────────────────────────────────────

/** Steps that each append their id to log.txt. `broken` throws after doing so. */
async function writeSteps(dir, names, broken) {
	await mkdir(dir, { recursive: true });
	for (const name of names) {
		await writeFile(
			join(dir, `${name}.mjs`),
			`import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';
export const id = '${name}';
export const describe = 'test step';
export async function run({ teamDir, dryRun, log, backup }) {
	log('looking');
	const path = join(teamDir, 'log.txt');
	await backup(path);
	if (!dryRun) await appendFile(path, '${name}\\n');
	if (${name === broken}) throw new Error('broken step');
}
`,
		);
	}
}

test('steps run once, in order, and the version records the last', async () => {
	await withDir(async (dir) => {
		const teamDir = join(dir, 'team');
		await mkdir(teamDir);
		await writeFile(join(teamDir, 'log.txt'), 'start\n');
		await writeSteps(join(dir, 'steps'), ['002-b', '001-a']);
		const opts = { teamDir, dir: join(dir, 'steps'), log: quiet };

		const before = await snapshot(teamDir);
		assert.deepEqual((await runMigrations({ ...opts, dryRun: true })).ran, ['001-a', '002-b']);
		assert.deepEqual(await snapshot(teamDir), before, 'a dry run writes nothing');

		assert.deepEqual(await runMigrations(opts), { from: 0, to: 2, ran: ['001-a', '002-b'] });
		assert.equal(await readFile(join(teamDir, 'log.txt'), 'utf-8'), 'start\n001-a\n002-b\n');
		assert.equal(await readVersion(teamDir), 2);
		assert.equal(await readFile(join(teamDir, 'archives/migrations/001-a/log.txt'), 'utf-8'), 'start\n');

		const after = await snapshot(teamDir);
		assert.deepEqual((await runMigrations(opts)).ran, []);
		assert.deepEqual(await snapshot(teamDir), after);
	});
});

test('a failed step stops the run at the last good version, and its rerun keeps the first backup', async () => {
	await withDir(async (dir) => {
		const teamDir = join(dir, 'team');
		await mkdir(teamDir);
		await writeFile(join(teamDir, 'log.txt'), 'start\n');
		const steps = join(dir, 'steps');
		await writeSteps(steps, ['001-a', '002-b', '003-c'], '002-b');
		const opts = { teamDir, dir: steps, log: quiet };
		await assert.rejects(runMigrations(opts), /broken step/);
		assert.equal(await readVersion(teamDir), 1);
		await assert.rejects(runMigrations(opts), /broken step/);
		assert.equal(await readFile(join(teamDir, 'archives/migrations/002-b/log.txt'), 'utf-8'), 'start\n001-a\n');
	});
});

test('two processes starting together run each step once', async () => {
	await withDir(async (dir) => {
		const teamDir = join(dir, 'team');
		await mkdir(teamDir);
		await writeSteps(join(dir, 'steps'), ['001-a']);
		const opts = { teamDir, dir: join(dir, 'steps'), log: quiet };
		const results = await Promise.all([runMigrations(opts), runMigrations(opts), runMigrations(opts)]);
		assert.equal(results.filter((r) => r.ran.length === 1).length, 1);
		assert.equal(await readFile(join(teamDir, 'log.txt'), 'utf-8'), '001-a\n');
	});
});

test('a schema.json that cannot be read stops the run instead of counting as version 0', async () => {
	await withDir(async (dir) => {
		await writeSteps(join(dir, 'steps'), ['001-a']);
		await writeFile(join(dir, 'schema.json'), '{ "version": "one" }');
		await assert.rejects(runMigrations({ teamDir: dir, dir: join(dir, 'steps'), log: quiet }), /fix it by hand/);
	});
});

test('a team from a newer teamos is left alone', async () => {
	await withDir(async (dir) => {
		await writeSteps(join(dir, 'steps'), ['001-a']);
		await writeFile(join(dir, 'schema.json'), '{ "version": 9 }');
		const lines = [];
		const result = await runMigrations({ teamDir: dir, dir: join(dir, 'steps'), log: (l) => lines.push(l) });
		assert.deepEqual(result.ran, []);
		assert.match(lines.join('\n'), /newer than this teamos/);
	});
});

test('init starts a new team at the latest version, and leaves an existing one to be upgraded', async () => {
	await withDir(async (dir) => {
		const init = (root) => exec(process.execPath, [join(TEAMOS_ROOT, 'scripts/init.mjs'), '--project', root]);
		const fresh = join(dir, 'fresh');
		await mkdir(fresh);
		await init(fresh);
		assert.equal(await readVersion(join(fresh, 'team')), await latestVersion());

		const old = join(dir, 'old');
		await mkdir(join(old, 'team'), { recursive: true });
		await writeFile(join(old, 'team/members.json'), '{ "members": [] }');
		await init(old);
		assert.equal(await readVersion(join(old, 'team')), 0);
	});
});

// ─── 001-decides-to-tasks ─────────────────────────────────────────────────────

const decide = (id, extra = {}) => {
	const fields = { from: 'Ada', to: '[Nate]', subject: `Question ${id}`, sentAt: '2026-11-01T00:00:00.000Z', ask: 'decide', default: 'Do it', defaultBy: '2026-11-05', ...extra };
	return `---\nid: ${id}\n${Object.entries(fields).map(([k, v]) => `${k}: ${v}`).join('\n')}\n---\n\nBody of ${id}.\n`;
};

test('001 makes a task of each open question in a human\'s inbox, and nothing else', async () => {
	await withDir(async (dir) => {
		const members = [
			{ name: 'Nate', type: 'human' },
			{ name: 'Kim', type: 'human' },
			{ name: 'Monitor', type: 'system' },
			{ name: 'Ada', type: 'ai' },
		];
		await writeFile(join(dir, 'members.json'), JSON.stringify({ members }));
		await mkdir(join(dir, 'messages'));
		for (const m of members) await mkdir(join(dir, 'members', m.name), { recursive: true });
		const store = {
			open: {},
			archived: {},
			full: { defaultBy: '2999-01-01', urgent: 'true', projectCode: 'web' },
			shared: { to: '[Kim]', cc: '[Nate]' },
			bare: { default: '', defaultBy: '' },
			answered: { resolvedBy: 'x', resolution: 'answered' },
			replaced: { supersededBy: 'open' },
			news: { ask: 'fyi' },
			alert: { from: 'Monitor' },
			internal: { to: '[Ada]' },
			deleted: {},
		};
		for (const [id, extra] of Object.entries(store)) await writeFile(join(dir, 'messages', `${id}.md`), decide(id, extra));
		const box = (member, name, items) => writeFile(join(dir, 'members', member, `${name}.json`), JSON.stringify({ items }));
		await box('Nate', 'inbox', ['open', 'shared', 'bare', 'full', 'news', 'alert', 'replaced', 'gone']);
		await box('Nate', 'archives', ['archived', 'answered']);
		await box('Kim', 'inbox', ['shared']);
		await box('Ada', 'inbox', ['internal']);
		const plain = { items: [{ id: 'p1', title: 'Buy milk', priority: 'later', notes: 'oat' }] };
		await writeFile(join(dir, 'members/Nate/todo.json'), JSON.stringify(plain));

		const before = await snapshot(dir);
		await runMigrations({ teamDir: dir, dryRun: true, log: quiet });
		assert.deepEqual(await snapshot(dir), before, 'a dry run writes nothing');

		const args = { teamDir: dir, dryRun: false, log: quiet, backup: async () => {} };
		await decidesToTasks(args);
		const after = await snapshot(dir);
		const nate = JSON.parse(after['members/Nate/todo.json']).items;
		assert.deepEqual(nate[0], plain.items[0], 'the plain todo is untouched');
		assert.deepEqual(nate.slice(1).map((i) => i.messageId), ['bare', 'full', 'open', 'shared']);
		assert.deepEqual(nate[2], {
			id: 'full-task',
			title: 'Question full',
			priority: 'pressing',
			projectCode: 'web',
			createdAt: '2026-11-01T00:00:00.000Z',
			from: 'Ada',
			messageId: 'full',
			default: 'Do it',
			defaultBy: '2999-01-01',
			urgent: true,
		});
		assert.deepEqual(JSON.parse(after['members/Kim/todo.json']).items.map((i) => i.messageId), ['shared']);
		assert.equal(after['members/Ada/todo.json'], undefined);
		for (const path of Object.keys(before)) {
			if (path !== 'members/Nate/todo.json') assert.equal(after[path], before[path], `${path} did not move`);
		}

		await decidesToTasks(args);
		assert.deepEqual(await snapshot(dir), after, 'a second run changes nothing');

		// The tasks behave like any other: answering one closes the question everywhere.
		const messaging = new FileMessagingAdapter(dir);
		const tasks = new FileTasksAdapter(dir, { messaging, push: async () => {} });
		await tasks.completeTodo('Kim', 'shared-task', { answer: 'Yes' });
		assert.equal((await messaging.readMessage('shared')).resolution, 'answered');
		assert.ok(!(await tasks.listTodos('Nate')).some((i) => i.messageId === 'shared'));
		await decidesToTasks(args);
		assert.deepEqual(await tasks.listTodos('Kim'), []);
	});
});
