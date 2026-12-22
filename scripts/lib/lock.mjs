import { randomBytes } from 'node:crypto';
import { mkdir, open, readFile, stat, unlink, utimes } from 'node:fs/promises';
import { dirname } from 'node:path';

/**
 * A cross-process lock: a file created with O_EXCL and removed when done.
 *
 * The holder touches the file while it works, so a lock whose mtime is older
 * than `staleMs` belongs to a process that died, and the next caller takes it
 * over. The lock is not re-entrant: never call something that takes the same
 * lock from inside `fn`.
 */

export const LOCK_STALE_MS = 10_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function tryCreate(path, token) {
	let handle;
	try {
		handle = await open(path, 'wx');
	} catch (err) {
		if (err.code === 'EEXIST') return false;
		throw err;
	}
	try {
		await handle.writeFile(token, 'utf-8');
	} finally {
		await handle.close();
	}
	return true;
}

async function isStale(path, staleMs) {
	try {
		return Date.now() - (await stat(path)).mtimeMs > staleMs;
	} catch {
		return false; // gone: free, not stale
	}
}

/**
 * Remove a dead holder's lock. Two waiters can both find it stale; without the
 * second lock here, the slower one would delete the lock the faster one had
 * just taken. Under it, the staleness check and the delete are one step.
 */
async function breakStale(path, token, staleMs) {
	const breaker = `${path}.break`;
	if (!(await tryCreate(breaker, token))) {
		if (await isStale(breaker, staleMs)) await unlink(breaker).catch(() => {});
		return;
	}
	try {
		if (await isStale(path, staleMs)) await unlink(path).catch(() => {});
	} finally {
		await unlink(breaker).catch(() => {});
	}
}

/**
 * Run `fn` holding the lock at `path`, and return what it returns.
 *
 * @template T
 * @param {string} path
 * @param {() => Promise<T> | T} fn
 * @param {{ staleMs?: number, timeoutMs?: number }} [options]
 * @returns {Promise<T>}
 */
export async function withLock(path, fn, { staleMs = LOCK_STALE_MS, timeoutMs = staleMs * 3 } = {}) {
	const token = `${process.pid} ${randomBytes(8).toString('hex')}`;
	await mkdir(dirname(path), { recursive: true });
	const deadline = Date.now() + timeoutMs;
	while (!(await tryCreate(path, token))) {
		if (await isStale(path, staleMs)) {
			await breakStale(path, token, staleMs);
			continue;
		}
		if (Date.now() > deadline) throw new Error(`Timed out waiting for the lock ${path}`);
		await sleep(5 + Math.random() * 20);
	}
	const beat = setInterval(() => {
		const now = new Date();
		utimes(path, now, now).catch(() => {});
	}, staleMs / 4);
	beat.unref();
	try {
		return await fn();
	} finally {
		clearInterval(beat);
		// Only ever remove our own: if we stalled long enough to be taken over,
		// the file there now is someone else's.
		const held = await readFile(path, 'utf-8').catch(() => null);
		if (held === token) await unlink(path).catch(() => {});
	}
}
