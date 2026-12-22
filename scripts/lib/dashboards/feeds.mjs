/**
 * Live data for dashboards.
 *
 * A feed is one of two things:
 *
 * - a script, `dashboard/feeds/<name>.mjs|.sh|.py`, that prints JSON. It runs
 *   as the member would: same user, same working directory and same environment
 *   as a chat with that member. It runs only when someone asks for it and its
 *   last result has aged past its refresh.
 * - a data file, `team/.logs/dashboards/<member>/<name>.json`, for something
 *   outside teamos that writes its own data. Its modification time is its age.
 *
 * Neither ever blocks a page: `read` answers at once with what is known, and
 * says `pending` while a run is under way. A failure keeps the last good value.
 */

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { buildMcpEnv } from '../agents/index.mjs';
import { resolveChatConfig } from '../chat/session.mjs';
import { dataFeedRoot, isName, listInside, memberRoot, readInside } from './files.mjs';

export const SCRIPT_EXTS = ['.mjs', '.sh', '.py'];
export const DEFAULT_REFRESH = 60;
/** A data file's writer keeps its own time, so assume less of it. */
export const DEFAULT_DATA_REFRESH = 300;
export const MIN_REFRESH = 15;
const MAX_REFRESH = 7 * 24 * 3600;
export const FEED_TIMEOUT_MS = 20_000;
export const MAX_OUTPUT = 256 * 1024;
const MAX_STDERR = 4096;
/** Scripts running at once, over all members. The rest wait their turn. */
const MAX_RUNNING = 4;
/** After this many refreshes without a good value, the data is out of date. */
export const STALE_AFTER = 3;
/** A forced refresh this soon after the last run is answered with that run. */
const FORCE_FLOOR_MS = 3000;
/** Variable names whose value is likely a secret. Whole words, so GIT_AUTHOR_NAME isn't one. */
const SECRET_KEY_RE = /(^|_)(TOKEN|SECRET|PASSWORD|PASSWD|PASS|PAT|KEY|APIKEY|CREDENTIALS?|AUTH|COOKIE)(_|$)/i;
const RUN_MARK = 'TEAMOS_FEED_RUN';

function command(ext, path) {
	if (ext === '.mjs') return [process.execPath, [path]];
	return [ext === '.py' ? 'python3' : 'bash', [path]];
}

/** `refresh: 300` in a comment near the top of a script. */
function headerRefresh(text) {
	for (const line of text.split('\n', 20)) {
		const m = /^\s*(?:#|\/\/|\/?\*)\s*refresh:\s*(\d+)\s*s?\s*(?:\*\/)?\s*$/i.exec(line);
		if (m) return Number(m[1]);
	}
	return undefined;
}

function clampRefresh(seconds, fallback) {
	if (typeof seconds !== 'number' || !Number.isFinite(seconds)) return fallback;
	return Math.min(MAX_REFRESH, Math.max(MIN_REFRESH, Math.round(seconds)));
}

/** `feeds/<name>.json`, `{ "refresh": 300 }`: settings for a script or a data file. */
async function sidecar(root, name) {
	const file = await readInside(root, ['dashboard', 'feeds', `${name}.json`], 16 * 1024);
	if (!file) return {};
	try {
		return JSON.parse(file.text) ?? {};
	} catch {
		throw new Error(`feeds/${name}.json is not valid JSON`);
	}
}

/** Find a feed by name: a script first, then a data file. Null when there is neither. */
async function locate(teamDir, member, name) {
	if (!isName(name)) return null;
	const root = await memberRoot(teamDir, member);
	for (const ext of SCRIPT_EXTS) {
		const file = await readInside(root, ['dashboard', 'feeds', name + ext], MAX_OUTPUT);
		if (!file) continue;
		const refresh = (await sidecar(root, name)).refresh ?? headerRefresh(file.text);
		return { kind: 'script', ext, path: file.path, mtimeMs: file.mtimeMs, refresh: clampRefresh(refresh, DEFAULT_REFRESH) };
	}
	const dataRoot = await dataFeedRoot(teamDir, member);
	const file = dataRoot && (await readInside(dataRoot, [`${name}.json`], MAX_OUTPUT));
	if (!file) return null;
	const refresh = (await sidecar(root, name)).refresh;
	return { kind: 'data', text: file.text, mtimeMs: file.mtimeMs, refresh: clampRefresh(refresh, DEFAULT_DATA_REFRESH) };
}

/** Every feed a member has, as `{ name, kind, refresh, error? }`. Runs nothing. */
export async function listFeeds(teamDir, member) {
	const root = await memberRoot(teamDir, member);
	const dataRoot = await dataFeedRoot(teamDir, member);
	const names = new Set(
		[
			...(await listInside(root, ['dashboard', 'feeds'], SCRIPT_EXTS)),
			...(dataRoot ? await listInside(dataRoot, [], ['.json']) : []),
		].map((f) => f.name),
	);
	return Promise.all(
		[...names].sort().map(async (name) => {
			try {
				const found = await locate(teamDir, member, name);
				return { name, kind: found?.kind, refresh: found?.refresh };
			} catch (err) {
				return { name, error: err.message };
			}
		}),
	);
}

// ─── Running a script ────────────────────────────────────────────────────────

/** The environment a chat with this member would get. */
export function feedEnv(teamDir, member, config = {}) {
	return {
		...buildMcpEnv({
			teamDir,
			memberName: member,
			messagingAdapterName: config.messaging?.adapter,
			tasksAdapterName: config.tasks?.adapter,
			scheduleAdapterName: config.schedule?.adapter,
			triggersAdapterName: config.triggers?.adapter,
			watchesAdapterName: config.watches?.adapter,
		}),
		...resolveChatConfig(config).env,
	};
}

/**
 * Blank out the values of secret-looking variables. A script that echoes its
 * environment, or fails with a token in the message, shouldn't put it on a
 * page. A backstop only: a secret read from a file isn't caught.
 */
function redactor(env) {
	const secrets = Object.entries(env)
		.filter(([key, v]) => SECRET_KEY_RE.test(key) && typeof v === 'string' && v.length >= 12)
		// A path to a secret isn't one, and blanking it would only hide what failed.
		.filter(([, v]) => !v.startsWith('/'))
		.map(([, v]) => v)
		.sort((a, b) => b.length - a.length);
	return (text) => secrets.reduce((t, secret) => t.replaceAll(secret, '[redacted]'), text);
}

function killGroup(pid) {
	try {
		if (process.platform === 'win32') spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' }).on('error', () => {});
		else process.kill(-pid, 'SIGKILL');
	} catch {
		// Already gone.
	}
}

/** Process groups of the scripts running now, killed with this process: its timers die with it. */
const groups = new Set();
const killGroups = () => groups.forEach(killGroup);
let watchingExit = false;

/** `exit` covers a normal end. A signal nobody else handles ends Node without it. */
function killGroupsOnExit() {
	if (watchingExit) return;
	watchingExit = true;
	process.on('exit', killGroups);
	for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
		process.once(signal, () => {
			killGroups();
			// Only our listener kept the signal from ending the process, and `once` has removed it.
			if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
		});
	}
}

/**
 * Kill what left the process group (`setsid`, a daemon). Every descendant still
 * carries the run's mark in its environment, which Linux lets us read.
 */
async function killMarked(mark) {
	if (process.platform !== 'linux') return;
	const needle = `${RUN_MARK}=${mark}`;
	// Again until a pass finds none: one that forks during the scan can be missed.
	for (let pass = 0; pass < 10; pass++) {
		const pids = (await readdir('/proc').catch(() => [])).filter((p) => /^\d+$/.test(p) && Number(p) !== process.pid);
		const killed = await Promise.all(
			pids.map(async (pid) => {
				const environ = await readFile(`/proc/${pid}/environ`, 'latin1').catch(() => '');
				if (!environ.split('\0').includes(needle)) return false;
				try {
					return process.kill(Number(pid), 'SIGKILL');
				} catch {
					return false; // Already gone.
				}
			}),
		);
		if (!killed.includes(true)) return;
	}
}

/**
 * Run one script to its end and return the JSON it printed. Rejects with a
 * message fit to show. Nothing it started outlives it.
 */
export async function runScript({ ext, path, cwd, env, timeoutMs = FEED_TIMEOUT_MS }) {
	killGroupsOnExit();
	const mark = randomUUID();
	const redact = redactor(env);
	const [file, args] = command(ext, path);
	const child = spawn(file, args, {
		cwd,
		env: { ...env, [RUN_MARK]: mark },
		stdio: ['ignore', 'pipe', 'pipe'],
		// Its own process group, so the whole tree can be killed at once.
		detached: process.platform !== 'win32',
		windowsHide: true,
	});

	if (child.pid) groups.add(child.pid);

	const chunks = [];
	let size = 0;
	let stderr = '';
	let stopped = null;
	const stop = (why) => {
		if (stopped) return;
		stopped = why;
		killGroup(child.pid);
	};

	const outcome = await new Promise((resolve) => {
		const timer = setTimeout(() => stop(`took longer than ${timeoutMs / 1000}s and was stopped`), timeoutMs);
		child.on('error', (err) => {
			clearTimeout(timer);
			resolve({ error: `could not start (${err.code ?? err.message})` });
		});
		child.stdout.on('data', (chunk) => {
			size += chunk.length;
			if (size > MAX_OUTPUT) stop(`printed more than ${MAX_OUTPUT / 1024} KB and was stopped`);
			else chunks.push(chunk);
		});
		child.stderr.setEncoding('utf-8');
		child.stderr.on('data', (chunk) => {
			stderr = (stderr + chunk).slice(-MAX_STDERR);
		});
		child.on('exit', async (code, signal) => {
			clearTimeout(timer);
			// A background child may still hold the pipes open; it goes too.
			killGroup(child.pid);
			groups.delete(child.pid);
			await killMarked(mark);
			const done = () => resolve({ code, signal });
			if (child.stdout.closed && child.stderr.closed) return done();
			const giveUp = setTimeout(() => {
				child.stdout.destroy();
				child.stderr.destroy();
				done();
			}, 1000);
			child.once('close', () => {
				clearTimeout(giveUp);
				done();
			});
		});
	});

	if (outcome.error) throw new Error(outcome.error);
	if (stopped) throw new Error(stopped);
	if (outcome.code !== 0) {
		const last = redact(stderr).trim().split('\n').at(-1)?.slice(0, 300);
		const how = outcome.signal ? `was killed (${outcome.signal})` : `exited with code ${outcome.code}`;
		throw new Error(last ? `${how}: ${last}` : how);
	}
	return parse(redact(Buffer.concat(chunks).toString('utf-8')), 'printed');
}

/** Parse feed output. The parser's own message quotes the text, so it isn't passed on. */
function parse(text, verb) {
	if (text.trim() === '') throw new Error(`${verb} nothing; it must be JSON`);
	try {
		return JSON.parse(text);
	} catch {
		throw new Error(`${verb} something that isn't valid JSON`);
	}
}

// ─── Runner ──────────────────────────────────────────────────────────────────

/**
 * Holds each feed's last good value and runs scripts as they come due. One per
 * dashboard process.
 */
export class FeedRunner {
	constructor({ teamDir, repoRoot, config = {}, timeoutMs = FEED_TIMEOUT_MS, now = Date.now }) {
		Object.assign(this, { teamDir, repoRoot, config, timeoutMs, now });
		/** `member/feed` → { value, asOf, error, triedAt, running } */
		this.states = new Map();
		this.active = 0;
		this.waiting = [];
	}

	/**
	 * What is known about a feed now, starting a run if it's due (or `force`d).
	 * Never waits for the run, never rejects.
	 */
	async read(member, name, { force = false } = {}) {
		const key = `${member}/${name}`;
		let found;
		try {
			found = await locate(this.teamDir, member, name);
			if (!found) throw new Error(`there is no feed called "${name}"`);
		} catch (err) {
			// A broken or missing feed shouldn't lose the last good value while it's fixed.
			const old = this.states.get(key);
			return { name, value: old?.value, asOf: old?.asOf ?? null, error: err.message, pending: false, stale: true };
		}
		const state = this.states.get(key) ?? {};
		this.states.set(key, state);
		if (found.kind === 'data') this._readData(state, found);
		else this._runIfDue(state, found, member, force);

		const pending = Boolean(state.running);
		const age = state.asOf === undefined ? Infinity : this.now() - state.asOf;
		return {
			name,
			kind: found.kind,
			refresh: found.refresh,
			value: state.value,
			asOf: state.asOf ?? null,
			error: state.error ?? null,
			pending,
			// While the first run in a while is under way, an old value isn't news.
			stale: age > STALE_AFTER * found.refresh * 1000 && !(pending && !state.error),
		};
	}

	/** Wait for a feed's current run, if any. */
	async settle(member, name) {
		await this.states.get(`${member}/${name}`)?.running;
	}

	_readData(state, found) {
		try {
			state.value = parse(found.text, 'contains');
			state.asOf = Math.min(found.mtimeMs, this.now());
			state.error = null;
		} catch (err) {
			state.error = err.message;
		}
	}

	_runIfDue(state, found, member, force) {
		if (state.running) return;
		const since = state.triedAt === undefined ? Infinity : this.now() - state.triedAt;
		const edited = state.mtimeMs !== found.mtimeMs;
		if (!edited && since < (force ? FORCE_FLOOR_MS : found.refresh * 1000)) return;
		state.mtimeMs = found.mtimeMs;
		state.running = this._slot()
			.then(() => {
				state.triedAt = this.now();
				return runScript({
					...found,
					cwd: this.repoRoot,
					env: feedEnv(this.teamDir, member, this.config),
					timeoutMs: this.timeoutMs,
				});
			})
			.then((value) => Object.assign(state, { value, asOf: this.now(), error: null }))
			.catch((err) => {
				state.error = err.message;
			})
			.finally(() => {
				state.running = null;
				this._release();
			});
	}

	async _slot() {
		if (this.active < MAX_RUNNING) this.active++;
		else await new Promise((go) => this.waiting.push(go));
	}

	_release() {
		const next = this.waiting.shift();
		if (next) next();
		else this.active--;
	}
}
