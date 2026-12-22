/**
 * Names and file access for member dashboards.
 *
 * Panel, component and feed names become path segments, and the dashboard
 * serves what it reads to a browser, so every access is checked twice: the
 * name against a strict single-segment pattern, then the resolved path, which
 * must be exactly where the name says. That second check refuses any symlink
 * on the way, whether it leads out of the member's folder or not.
 */

import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, readdir, realpath, rename, unlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Same rule the dashboard applies when creating a member. */
const MEMBER_RE = /^[A-Za-z][A-Za-z0-9_-]{0,48}$/;
/** Panels, components and feeds. */
export const NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
export const MAX_NAME = 64;

export function dashError(status, message) {
	const err = new Error(message);
	err.status = status;
	return err;
}

export function isName(name) {
	return typeof name === 'string' && name.length <= MAX_NAME && NAME_RE.test(name);
}

export function requireName(name, what) {
	if (!isName(name)) {
		throw dashError(
			400,
			`${what} ${JSON.stringify(name)} is not a valid name: use lowercase letters, digits and "-", starting with a letter or digit (max ${MAX_NAME}).`,
		);
	}
	return name;
}

/**
 * The member's real folder. `teamDir` itself may be a link (a mounted or
 * linked team/), but nothing below it may be.
 */
export async function memberRoot(teamDir, member) {
	if (typeof member !== 'string' || !MEMBER_RE.test(member)) {
		throw dashError(400, `Invalid member name: ${JSON.stringify(member)}`);
	}
	return resolveExact(await realpath(teamDir), ['members', member], `Member "${member}" not found`);
}

/** Where a member outside teamos drops data-file feeds. `.logs` may itself be a link; nothing below may. */
export async function dataFeedRoot(teamDir, member) {
	if (typeof member !== 'string' || !MEMBER_RE.test(member)) {
		throw dashError(400, `Invalid member name: ${JSON.stringify(member)}`);
	}
	let logs;
	try {
		logs = await realpath(join(teamDir, '.logs'));
	} catch {
		return null;
	}
	try {
		return await resolveExact(logs, ['dashboards', member], 'none');
	} catch (err) {
		if (err.status === 404) return null;
		throw err;
	}
}

/** Join and insist the real path is that very path. */
async function resolveExact(root, segments, missing) {
	const wanted = join(root, ...segments);
	let real;
	try {
		real = await realpath(wanted);
	} catch (err) {
		// A dangling link is ENOENT too, and not worth telling apart.
		if (err.code === 'ENOENT' || err.code === 'ENOTDIR') throw dashError(404, missing);
		throw dashError(400, `${segments.join('/')} can't be opened (${err.code})`);
	}
	if (real !== wanted) throw dashError(403, `${segments.join('/')} is, or sits behind, a symbolic link: refused`);
	return real;
}

/**
 * Read a regular file under `root`. Returns `{ text, mtimeMs, size }`, or null
 * when it isn't there. Throws on a link, a non-file, or one over `maxBytes`.
 */
export async function readInside(root, segments, maxBytes) {
	let path;
	try {
		path = await resolveExact(root, segments, 'missing');
	} catch (err) {
		if (err.status === 404) return null;
		throw err;
	}
	const label = segments.join('/');
	// O_NOFOLLOW closes the gap between the check and the open; O_NONBLOCK keeps
	// a named pipe from hanging the read.
	const handle = await open(
		path,
		constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
	).catch((err) => {
		throw dashError(400, `${label} can't be opened (${err.code})`);
	});
	try {
		const info = await handle.stat();
		if (!info.isFile()) throw dashError(400, `${label} is not a regular file`);
		if (info.size > maxBytes) {
			throw dashError(413, `${label} is ${Math.ceil(info.size / 1024)} KB; the limit is ${maxBytes / 1024} KB`);
		}
		return { path, text: await handle.readFile('utf-8'), mtimeMs: Math.round(info.mtimeMs), size: info.size };
	} finally {
		await handle.close();
	}
}

/** Names of the files in `root/segments` with one of `exts`, as `{ name, ext }`, sorted. */
export async function listInside(root, segments, exts) {
	let dir;
	try {
		dir = await resolveExact(root, segments, 'missing');
	} catch (err) {
		if (err.status === 404) return [];
		throw err;
	}
	const out = [];
	for (const file of (await readdir(dir)).sort()) {
		const ext = exts.find((e) => file.endsWith(e));
		if (!ext) continue;
		const name = file.slice(0, -ext.length);
		if (isName(name)) out.push({ name, ext });
	}
	return out;
}

/**
 * Write a file under `root` by rename, so a reader never sees half of it and an
 * existing link at the target is replaced, not followed. `mtimeMs` keeps an
 * old modification time.
 */
export async function writeInside(root, segments, text, { mtimeMs } = {}) {
	const dirs = segments.slice(0, -1);
	await mkdir(join(root, ...dirs), { recursive: true }).catch((err) => {
		throw dashError(400, `${dirs.join('/')} can't be created (${err.code})`);
	});
	const dir = await resolveExact(root, dirs, `${dirs.join('/')} not found`);
	const target = join(dir, segments.at(-1));
	const tmp = `${target}.${randomBytes(4).toString('hex')}.tmp`;
	try {
		await writeFile(tmp, text, { encoding: 'utf-8', flag: 'wx' });
		if (mtimeMs !== undefined) await utimes(tmp, new Date(), new Date(mtimeMs));
		await rename(tmp, target);
	} catch (err) {
		await unlink(tmp).catch(() => {});
		throw err;
	}
}

/** Remove a file under `root` (a link is removed, not followed). Returns whether there was one. */
export async function removeInside(root, segments) {
	let dir;
	try {
		dir = await resolveExact(root, segments.slice(0, -1), 'missing');
	} catch (err) {
		if (err.status === 404) return false;
		throw err;
	}
	try {
		await unlink(join(dir, segments.at(-1)));
		return true;
	} catch (err) {
		if (err.code === 'ENOENT') return false;
		throw err;
	}
}
