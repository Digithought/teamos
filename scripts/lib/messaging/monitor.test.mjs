import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { callTool } from './call-tool.testutil.mjs';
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
	try {
		await fn(new FileMessagingAdapter(dir), dir);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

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

test("a human's urgent flag means nothing and is not stored", async () => {
	await withTeam(async (adapter, dir) => {
		const { id } = await adapter.sendMessage({ from: 'Nate', to: ['Cy'], subject: 'x', body: 'x', urgent: true });
		assert.doesNotMatch(await readFile(join(dir, 'messages', `${id}.md`), 'utf-8'), /urgent/);
	});
});
