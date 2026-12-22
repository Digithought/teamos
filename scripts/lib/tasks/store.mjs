import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { withLock } from '../lock.mjs';

/**
 * The todo.json files themselves: reading, and changing one safely.
 *
 * A todo list is one JSON file rewritten whole, and several processes change
 * it: a member's cycle, a chat with the same member, the dashboard, another
 * member assigning a task, the CLI. So every change goes through
 * `mutateTodos`, which holds a cross-process lock from the read to the write
 * and replaces the file with a rename, so a reader never sees half of one.
 *
 * This file knows nothing about messages, so the messaging adapter can use it
 * to close the tasks linked to a message without an import cycle.
 */

export function todoPath(teamDir, member) {
	return join(teamDir, 'members', member, 'todo.json');
}

/** Locks live with the logs: git-ignored, and never synced between machines. */
export function lockPath(teamDir, name) {
	return join(teamDir, '.logs', 'locks', `${name}.lock`);
}

const isItem = (item) => typeof item === 'object' && item !== null && !Array.isArray(item);

/**
 * A member's items. Anything in the list that isn't an object is left out. A
 * list we can't parse reads as empty, or throws when `strict`: whoever shows it
 * to its owner or writes it back must know the difference.
 */
export async function readTodos(teamDir, member, options) {
	return (await readRaw(teamDir, member, options)).filter(isItem);
}

async function readRaw(teamDir, member, { strict = false } = {}) {
	const path = todoPath(teamDir, member);
	let raw;
	try {
		raw = await readFile(path, 'utf-8');
	} catch (err) {
		if (strict && err.code !== 'ENOENT') throw err;
		return [];
	}
	try {
		const data = JSON.parse(raw);
		if (Array.isArray(data?.items)) return data.items;
	} catch {
		/* handled below */
	}
	if (strict && raw.trim()) throw new Error(`${path} is not a valid todo list; fix it by hand before changing it`);
	return [];
}

async function writeTodos(teamDir, member, items) {
	const path = todoPath(teamDir, member);
	const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
	try {
		await writeFile(tmp, `${JSON.stringify({ items }, null, '\t')}\n`, 'utf-8');
		await rename(tmp, path);
	} catch (err) {
		await unlink(tmp).catch(() => {});
		throw err;
	}
}

/**
 * Change a member's list under its lock. `change(items)` edits the array in
 * place and returns the caller's result; the file is written only when the
 * list differs afterwards, and not at all when `change` throws.
 *
 * @template T
 * @param {string} teamDir
 * @param {string} member
 * @param {(items: Object[]) => T} change
 * @returns {Promise<T>}
 */
export async function mutateTodos(teamDir, member, change) {
	await mkdir(dirname(todoPath(teamDir, member)), { recursive: true });
	return withLock(lockPath(teamDir, `todo-${member}`), async () => {
		const raw = await readRaw(teamDir, member, { strict: true });
		const items = raw.filter(isItem);
		const before = JSON.stringify(items);
		const result = change(items);
		// What isn't an item goes back as it was: a hand edit went wrong, and it may matter to someone.
		if (JSON.stringify(items) !== before) await writeTodos(teamDir, member, [...items, ...raw.filter((i) => !isItem(i))]);
		return result;
	});
}

/** Every member with a directory, so a list is found even if the roster lost its owner. */
export async function membersWithLists(teamDir) {
	try {
		const entries = await readdir(join(teamDir, 'members'), { withFileTypes: true });
		return entries.filter((e) => e.isDirectory()).map((e) => e.name).sort();
	} catch {
		return [];
	}
}

/**
 * Close assigned tasks that point at a message, because the message's own
 * thread settled them. Returns what was closed.
 *
 * @param {string} teamDir
 * @param {string} messageId
 * @param {(item: Object, owner: string) => boolean} [matches] — narrows which linked tasks close
 */
export async function closeLinkedTodos(teamDir, messageId, matches = () => true) {
	const isLinked = (item, owner) => item?.messageId === messageId && !!item.from && matches(item, owner);
	const closed = [];
	for (const owner of await membersWithLists(teamDir)) {
		// Look without the lock first: almost every list has nothing to close.
		if (!(await readTodos(teamDir, owner)).some((i) => isLinked(i, owner))) continue;
		await mutateTodos(teamDir, owner, (items) => {
			for (let i = items.length - 1; i >= 0; i--) {
				if (isLinked(items[i], owner)) closed.push({ member: owner, item: items.splice(i, 1)[0] });
			}
		});
	}
	return closed;
}

/** Point tasks at the message that replaced theirs. */
export async function relinkTodos(teamDir, fromId, toId) {
	for (const owner of await membersWithLists(teamDir)) {
		if (!(await readTodos(teamDir, owner)).some((i) => i?.messageId === fromId)) continue;
		await mutateTodos(teamDir, owner, (items) => {
			for (const item of items) if (item?.messageId === fromId) item.messageId = toId;
		});
	}
}
