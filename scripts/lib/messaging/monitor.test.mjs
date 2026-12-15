import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { FileMessagingAdapter, MessageValidationError } from './file.mjs';

// Nate is the human, Monitor a system member (host-written alerts), Cy and Bo agents.
const MEMBERS = [
	{ name: 'Nate', type: 'human' },
	{ name: 'Monitor', type: 'system' },
	{ name: 'Cy', type: 'ai' },
	{ name: 'Bo', type: 'ai' },
];

async function withTeam(fn) {
	const root = await mkdtemp(join(tmpdir(), 'teamos-monitor-'));
	const dir = join(root, 'team');
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, 'members.json'), JSON.stringify({ members: MEMBERS }), 'utf-8');
	const pushes = [];
	try {
		await fn(new FileMessagingAdapter(dir, { push: async (msg) => pushes.push(msg) }), dir, pushes);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

const FUTURE = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
const decide = (extra = {}) => ({
	from: 'Cy',
	to: ['Nate'],
	subject: 'Production is down: approve the rollback?',
	body: 'Context... options... I recommend rolling back.',
	ask: 'decide',
	default: 'Roll back',
	defaultBy: FUTURE,
	...extra,
});

async function rejects(promise, pattern) {
	await assert.rejects(promise, (err) => {
		assert.ok(err instanceof MessageValidationError, `expected a MessageValidationError, got ${err}`);
		assert.match(err.message, pattern);
		return true;
	});
}

// ─── Monitor: only the host sends as it ──────────────────────────────────────

test('nothing in teamos sends as a system member (dashboard and MCP both go through the adapter)', async () => {
	await withTeam(async (adapter) => {
		await rejects(
			adapter.sendMessage({ from: 'Monitor', to: ['Cy'], subject: 'Alert', body: 'x', ask: 'fyi' }),
			/Monitor is a system member: only the host writes as it/,
		);
		await rejects(
			adapter.supersedeMessage({ from: 'Monitor', supersedes: ['x'], to: ['Cy'], body: 'x' }),
			/Monitor is a system member/,
		);
	});
});

test('a system member is never a recipient: it reads nothing', async () => {
	await withTeam(async (adapter) => {
		await rejects(adapter.sendMessage({ from: 'Cy', to: ['Monitor'], subject: 'Ack', body: 'on it' }), /reads nothing/);
		await rejects(adapter.sendMessage({ from: 'Cy', to: ['Bo'], cc: ['Monitor'], subject: 'x', body: 'x' }), /reads nothing/);
	});
});

const SERVER = join(dirname(fileURLToPath(import.meta.url)), 'mcp-server.mjs');

/** Call one tool through a real teamos-tools server; resolves to the JSON-RPC response. */
function callTool(teamDir, env, name, args) {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [SERVER], {
			env: { PATH: process.env.PATH, TEAMOS_TEAM_DIR: teamDir, ...env },
			stdio: ['pipe', 'pipe', 'ignore'],
		});
		let buf = '';
		const timer = setTimeout(() => {
			child.kill();
			reject(new Error('mcp-server did not answer'));
		}, 10_000);
		child.stdout.on('data', (chunk) => {
			buf += chunk;
			for (const line of buf.split('\n').slice(0, -1)) {
				const msg = JSON.parse(line);
				if (msg.id === 2) {
					clearTimeout(timer);
					child.kill();
					resolve(msg);
				}
			}
			buf = buf.slice(buf.lastIndexOf('\n') + 1);
		});
		child.on('error', reject);
		child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
		child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } })}\n`);
	});
}

test('an agent is refused as Monitor through teamos-tools, however it asks', async () => {
	await withTeam(async (_adapter, dir) => {
		const args = { to: ['Cy'], subject: 'Production down', body: 'x', ask: 'fyi' };
		// A cycle (identity set) naming Monitor.
		let res = await callTool(dir, { TEAMOS_MEMBER_NAME: 'Cy' }, 'send_message', { ...args, member: 'Monitor' });
		assert.match(res.error?.message ?? '', /You are Cy/);
		// An interactive session (no identity) naming Monitor: the system-member guard.
		res = await callTool(dir, {}, 'send_message', { ...args, member: 'Monitor' });
		assert.match(res.error?.message ?? '', /can't send as Monitor, a system member/);
		// A process started as Monitor.
		res = await callTool(dir, { TEAMOS_MEMBER_NAME: 'Monitor' }, 'supersede_message', { ...args, supersedes: ['x'] });
		assert.match(res.error?.message ?? '', /can't send as Monitor, a system member/);
		// Nothing was written.
		await assert.rejects(readFile(join(dir, 'members', 'Cy', 'inbox.json'), 'utf-8'));
	});
});

// ─── urgent: only on a decide ─────────────────────────────────────────────────

test('urgent without ask: decide is refused', async () => {
	await withTeam(async (adapter) => {
		await rejects(
			adapter.sendMessage({ from: 'Cy', to: ['Nate'], subject: 'x', body: 'x', ask: 'fyi', urgent: true }),
			/urgent: true needs ask: "decide", not ask: "fyi"[\s\S]*only they can do or approve/,
		);
		await rejects(
			adapter.sendMessage({ from: 'Cy', to: ['Bo'], subject: 'x', body: 'x', urgent: true }),
			/urgent: true needs ask: "decide"/,
		);
		await rejects(adapter.sendMessage(decide({ urgent: 'yes' })), /urgent must be true or left out/);
		await rejects(
			adapter.supersedeMessage({ from: 'Cy', supersedes: ['x'], to: ['Nate'], body: 'x', ask: 'fyi', urgent: true }),
			/urgent: true needs ask: "decide"/,
		);
	});
});

test('an urgent decide is stored with urgent: true and pushed once; a plain decide is not pushed', async () => {
	await withTeam(async (adapter, dir, pushes) => {
		const { id } = await adapter.sendMessage(decide({ urgent: true }));
		assert.equal(pushes.length, 1);
		assert.equal(pushes[0].id, id);
		assert.equal(pushes[0].subject, 'Production is down: approve the rollback?');
		assert.match(await readFile(join(dir, 'messages', `${id}.md`), 'utf-8'), /^urgent: true$/m);
		assert.equal((await adapter.readMessage(id)).urgent, true);
		assert.equal((await adapter.listInbox('Nate'))[0].urgent, true);

		await adapter.sendMessage(decide());
		assert.equal(pushes.length, 1);
	});
});

test("a human's urgent flag means nothing and pages nobody", async () => {
	await withTeam(async (adapter, dir, pushes) => {
		const { id } = await adapter.sendMessage({ from: 'Nate', to: ['Cy'], subject: 'x', body: 'x', urgent: true });
		assert.equal(pushes.length, 0);
		assert.doesNotMatch(await readFile(join(dir, 'messages', `${id}.md`), 'utf-8'), /urgent/);
	});
});
