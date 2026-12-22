import assert from 'node:assert/strict';
import { access, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { withLock } from './lock.mjs';

async function withDir(fn) {
	const dir = await mkdtemp(join(tmpdir(), 'teamos-lock-'));
	try {
		await fn(join(dir, 'locks', 'x.lock'), dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('one holder at a time, and the lock is gone afterwards, even after a throw', async () => {
	await withDir(async (path) => {
		let inside = 0;
		let most = 0;
		await Promise.all(
			Array.from({ length: 8 }, () =>
				withLock(path, async () => {
					most = Math.max(most, ++inside);
					await sleep(2);
					inside--;
				}),
			),
		);
		assert.equal(most, 1);
		await assert.rejects(withLock(path, () => { throw new Error('boom'); }), /boom/);
		await assert.rejects(access(path));
	});
});

test('a dead holder is taken over once, by one waiter at a time', async () => {
	await withDir(async (path) => {
		await withLock(path, () => {});
		await writeFile(path, 'dead', 'utf-8');
		const old = new Date(Date.now() - 60_000);
		await utimes(path, old, old);
		let inside = 0;
		let most = 0;
		await Promise.all(
			Array.from({ length: 6 }, () =>
				withLock(path, async () => {
					most = Math.max(most, ++inside);
					await sleep(5);
					inside--;
				}),
			),
		);
		assert.equal(most, 1);
	});
});

test('a slow holder keeps its lock past the stale age; a waiter gives up with an error', async () => {
	await withDir(async (path) => {
		const slow = withLock(path, () => sleep(400), { staleMs: 100 });
		await sleep(20);
		await assert.rejects(withLock(path, () => {}, { staleMs: 100, timeoutMs: 250 }), /Timed out waiting for the lock/);
		await slow;
		await withLock(path, () => {});
	});
});

test('a takeover that died half way is waited out, not spun on', async () => {
	await withDir(async (path) => {
		await withLock(path, () => {});
		await writeFile(path, 'dead', 'utf-8');
		const old = new Date(Date.now() - 60_000);
		await utimes(path, old, old);
		await writeFile(`${path}.break`, 'dead', 'utf-8');
		const cpu = process.cpuUsage();
		await withLock(path, () => {}, { staleMs: 600 });
		const { user, system } = process.cpuUsage(cpu);
		assert.ok(user + system < 300_000, `used ${user + system}µs of CPU`);
		await writeFile(path, 'dead', 'utf-8');
		await utimes(path, old, old);
		await writeFile(`${path}.break`, 'dead', 'utf-8');
		await assert.rejects(withLock(path, () => {}, { staleMs: 5000, timeoutMs: 100 }), /Timed out/);
	});
});
