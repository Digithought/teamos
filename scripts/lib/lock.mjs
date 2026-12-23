import { randomBytes } from 'node:crypto';
import { readFileSync, readlinkSync } from 'node:fs';
import { mkdir, open, readFile, rename, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/**
 * Cross-process locks, and the one way to change a JSON file that several
 * processes write (`updateJson`, or `lockState` around your own read and
 * `replaceFile`).
 *
 * A lock is a file created with O_EXCL and removed when done. It names its
 * holder. When the holder can be looked up (Linux, same boot and same PID
 * namespace) that decides: a dead holder's lock is free at once, and a live
 * one's never is, however long it stalls. A holder is a PID *and* its start
 * time, so another process that gets the same PID is not mistaken for it. When
 * it can't be looked up (another container, a container since restarted, not
 * Linux) the file's age decides: the holder touches it while it works, so one
 * older than `staleMs` belongs to a process that died.
 *
 * Locks are not re-entrant: never call something that takes the same lock from
 * inside `fn`.
 */

export const LOCK_STALE_MS = 10_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ─── Who holds it ──────────────────────────────────────────────────────────────

/** What a PID is relative to: this boot and this PID namespace. Null where there is no /proc. */
const HERE = (() => {
	try {
		return `${readFileSync('/proc/sys/kernel/random/boot_id', 'utf-8').trim()} ${readlinkSync('/proc/self/ns/pid')}`;
	} catch {
		return null;
	}
})();

/** A name for a running process that no later process will share, or null when there is no such process (or no /proc). */
export function procId(pid = process.pid) {
	if (!HERE) return null;
	try {
		const raw = readFileSync(`/proc/${pid}/stat`, 'utf-8');
		// Fields after the command name, which may itself hold spaces and brackets.
		const fields = raw.slice(raw.lastIndexOf(')') + 2).split(' ');
		// A zombie has ended; its parent just hasn't collected it.
		return fields[0] === 'Z' || fields[0] === 'X' ? null : `${HERE} ${pid} ${fields[19]}`;
	} catch {
		return null;
	}
}

/** Whether the process `procId` named is still running; null when that can't be told from here. */
export function isProcAlive(id) {
	if (!HERE || typeof id !== 'string' || !id.startsWith(`${HERE} `)) return null;
	return procId(pidOf(id)) === id;
}

export function pidOf(id) {
	return Number(id.split(' ').at(-2));
}

// ─── The lock file ─────────────────────────────────────────────────────────────

async function tryCreate(path, text) {
	let handle;
	try {
		handle = await open(path, 'wx');
	} catch (err) {
		if (err.code === 'EEXIST') return false;
		throw err;
	}
	try {
		await handle.writeFile(text, 'utf-8');
	} finally {
		await handle.close();
	}
	return true;
}

async function readHolder(path) {
	try {
		const data = JSON.parse(await readFile(path, 'utf-8'));
		return data && typeof data === 'object' ? data : {};
	} catch {
		return {}; // gone, or its writer died before finishing: age decides
	}
}

async function isStale(path, staleMs) {
	const alive = isProcAlive((await readHolder(path)).proc);
	if (alive !== null) return !alive;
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
async function breakStale(path, text, staleMs, onTakeover) {
	const breaker = `${path}.break`;
	if (!(await tryCreate(breaker, text))) {
		if (await isStale(breaker, staleMs)) await unlink(breaker).catch(() => {});
		return;
	}
	try {
		if (await isStale(path, staleMs)) {
			await onTakeover?.(await readHolder(path));
			await unlink(path).catch(() => {});
		}
	} finally {
		await unlink(breaker).catch(() => {});
	}
}

/** Who holds the lock at `path`: what they stored, plus `alive` (true, or null when only its age vouches for it). Null when it is free. */
export async function lockHolder(path, { staleMs = LOCK_STALE_MS } = {}) {
	try {
		await stat(path);
	} catch {
		return null;
	}
	const holder = await readHolder(path);
	if (await isStale(path, staleMs)) return null;
	return { ...holder, alive: isProcAlive(holder.proc) };
}

/**
 * Take the lock if it is free, without waiting: a handle, or null. The handle
 * keeps the lock fresh until `release()`; `update(patch)` adds to what it says
 * about the holder. `onTakeover(holder)` runs before a dead holder's lock is
 * replaced.
 */
export async function tryLock(path, { staleMs = LOCK_STALE_MS, info = {}, onTakeover } = {}) {
	const data = { ...info, id: randomBytes(8).toString('hex'), pid: process.pid, proc: procId() };
	const text = JSON.stringify(data);
	await mkdir(dirname(path), { recursive: true });
	if (!(await tryCreate(path, text))) {
		if (!(await isStale(path, staleMs))) return null;
		await breakStale(path, text, staleMs, onTakeover);
		if (!(await tryCreate(path, text))) return null;
	}
	const beat = setInterval(() => {
		const now = new Date();
		utimes(path, now, now).catch(() => {});
	}, staleMs / 4);
	beat.unref();
	// Only ever touch our own: if we were taken over, the file there now is someone else's.
	const ifOurs = async (fn) => ((await readHolder(path)).id === data.id ? fn() : undefined);
	let last = Promise.resolve();
	const inTurn = (fn) => (last = last.catch(() => {}).then(() => ifOurs(fn)));
	return {
		update: (patch) => inTurn(() => replaceFile(path, JSON.stringify(Object.assign(data, patch)))),
		release: () => {
			clearInterval(beat);
			return inTurn(() => unlink(path).catch(() => {}));
		},
	};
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
	const deadline = Date.now() + timeoutMs;
	let lock;
	while (!(lock = await tryLock(path, { staleMs }))) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for the lock ${path}`);
		await sleep(5 + Math.random() * 20);
	}
	try {
		return await fn();
	} finally {
		await lock.release();
	}
}

// ─── Shared state files ────────────────────────────────────────────────────────

/** Locks live with the logs: git-ignored, and never synced between machines. */
export function lockPath(teamDir, name) {
	return join(teamDir, '.logs', 'locks', `${name}.lock`);
}

/** Run `fn` holding the team's lock called `name`: around the read, the change and the write. */
export function lockState(teamDir, name, fn) {
	return withLock(lockPath(teamDir, name), fn);
}

/** Replace a file by rename, so a reader never sees half of it. */
export async function replaceFile(path, text) {
	const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
	try {
		await writeFile(tmp, text, 'utf-8');
		await rename(tmp, path);
	} catch (err) {
		await unlink(tmp).catch(() => {});
		throw err;
	}
}

/**
 * Change the JSON file at `path` under the lock called `name`. `change(data)`
 * edits it in place and returns the caller's result; the file is written only
 * when it differs afterwards. A missing file starts as `fallback`; one that
 * isn't JSON throws, rather than being replaced by a fresh one.
 */
export function updateJson(teamDir, name, path, fallback, change) {
	return lockState(teamDir, name, async () => {
		let raw = null;
		try {
			raw = await readFile(path, 'utf-8');
		} catch (err) {
			if (err.code !== 'ENOENT') throw err;
		}
		let data = structuredClone(fallback);
		if (raw?.trim()) {
			try {
				data = JSON.parse(raw);
			} catch (err) {
				throw new Error(`${path} is not valid JSON (${err.message}); fix it by hand before changing it`);
			}
		}
		const before = JSON.stringify(data);
		const result = await change(data);
		if (JSON.stringify(data) !== before) await replaceFile(path, `${JSON.stringify(data, null, '\t')}\n`);
		return result;
	});
}
