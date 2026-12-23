/**
 * Notes to a running agent: a short message from a person that reaches a member
 * in the middle of its cycle. See teamos/docs/running-notes.md.
 *
 * Each cycle has its own folder, named after its log, so a note can only ever
 * reach the run it was sent to:
 *
 *   team/.logs/notes/<Member>.<priority>.<ts>/
 *     run.json          { id, member, priority, log, startedAt, closedAt? }
 *     pending/<id>.json a note waiting to be seen
 *     taken/<id>.json   the same file once the run's hook took it (deliveredAt, during)
 *     nudged/           which sub-agents have been asked to wrap up, one empty file each
 *     ended             ids of the run's background tasks that have finished, one per line
 *     wakes             one byte for each time a note woke the agent as it stopped
 *     waiter            the token of the hook now waiting with the agent (hook.mjs)
 *
 * A note is taken by renaming it, which only one process can do, so it is
 * delivered once at most. "Not delivered" is never written down: it is what a
 * pending note in a run that is over means, which also holds for a run whose
 * runner was killed. A run that got no notes leaves no folder.
 */

import { randomBytes } from 'node:crypto';
import { appendFileSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { STALE_RUN_MS, isValidMember } from '../logs.mjs';

export const MAX_NOTE_CHARS = 2000;
/** How long a note that never arrived is still reported once a later cycle has begun. */
const REPORT_MISSED_MS = 60 * 60 * 1000;
/** Notes handed over at once. Claude Code moves hook output over 10,000 characters to a file. */
const TAKE_AT_ONCE = 4;
/** An agent waiting on background work sees a note within a second; only after that is it stuck. */
const WRAP_UP_AFTER_MS = 5000;

/**
 * How often notes may keep a run going as its agent stops. Claude Code allows 8 in a row; past that
 * it drops the note and can end the run early.
 */
export const MAX_WAKES = 6;

const SAFE_ID = /^[A-Za-z0-9_-]{1,100}$/;

const notesRoot = (teamDir) => join(teamDir, '.logs', 'notes');

function fail(status, message) {
	return Object.assign(new Error(message), { status });
}

function readJsonSync(file) {
	try {
		return JSON.parse(readFileSync(file, 'utf-8'));
	} catch {
		return null;
	}
}

function listJson(dir) {
	try {
		return readdirSync(dir)
			.filter((f) => f.endsWith('.json'))
			.sort();
	} catch {
		return [];
	}
}

// ─── The runner's side ─────────────────────────────────────────────────────────

/** Start accepting notes for the cycle that writes `logFile`. Ends any run this member left open. */
export async function openRun(teamDir, { member, priority, logFile }) {
	for (const { dir, run } of await runsOf(teamDir, member)) {
		if (!run.closedAt) await closeRun({ dir, logFile: run.log });
	}
	const id = basename(logFile, '.log');
	const dir = join(notesRoot(teamDir), id);
	await mkdir(join(dir, 'pending'), { recursive: true });
	await mkdir(join(dir, 'taken'), { recursive: true });
	await mkdir(join(dir, 'nudged'), { recursive: true });
	const run = { id, member, priority, log: logFile, startedAt: new Date().toISOString() };
	await writeFile(join(dir, 'run.json'), JSON.stringify(run), 'utf-8');
	return { id, dir, logFile };
}

/** The run is over: whatever is still pending was not delivered, and the log says so. Never throws. */
export async function closeRun({ dir, logFile }) {
	try {
		const file = join(dir, 'run.json');
		const run = JSON.parse(await readFile(file, 'utf-8'));
		await writeJson(file, { ...run, closedAt: new Date().toISOString() });
		const missed = listJson(join(dir, 'pending')).map((f) => readJsonSync(join(dir, 'pending', f)));
		for (const note of missed) {
			if (note) appendLog(logFile, `not delivered, the cycle ended first`, note);
		}
		if (missed.length === 0 && listJson(join(dir, 'taken')).length === 0) await rm(dir, { recursive: true, force: true });
	} catch {
		/* the notes keep; a run without a readable run.json is ignored */
	}
}

/** A background task of the run has finished, so a hook waiting on it must let go (hook.mjs). */
export function taskEnded({ dir }, taskId) {
	try {
		appendFileSync(join(dir, 'ended'), `${taskId}\n`);
	} catch {
		/* the waiting hook gives up by itself in the end */
	}
}

// ─── The sender's side ─────────────────────────────────────────────────────────

async function writeJson(file, value) {
	const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
	await writeFile(tmp, JSON.stringify(value), 'utf-8');
	await rename(tmp, file);
}

/** A member's runs that have a folder, newest first. */
async function runsOf(teamDir, member) {
	if (!isValidMember(member)) throw fail(400, 'Invalid member name');
	const names = (await readdir(notesRoot(teamDir)).catch(() => [])).filter((n) => n.startsWith(`${member}.`));
	return names
		.map((name) => ({ dir: join(notesRoot(teamDir), name), run: readJsonSync(join(notesRoot(teamDir), name, 'run.json')) }))
		.filter(({ run }) => run?.member === member)
		.sort((a, b) => b.run.startedAt.localeCompare(a.run.startedAt));
}

/** Open, and its log still growing: a runner that was killed never closes its run. */
async function isLive(run) {
	if (run.closedAt) return false;
	const info = await stat(run.log).catch(() => null);
	return info !== null && Date.now() - info.mtimeMs < STALE_RUN_MS;
}

function describeNote(note, status) {
	const { id, from, text, sentAt, wrapUp, deliveredAt, during } = note;
	return { id, from, text, sentAt, wrapUp: wrapUp === true, status, deliveredAt: deliveredAt ?? null, during: during ?? null };
}

function readNotes(dir, sub, status) {
	return listJson(join(dir, sub))
		.map((f) => readJsonSync(join(dir, sub, f)))
		.filter(Boolean)
		.map((note) => describeNote(note, status));
}

/**
 * The member's newest run with a folder, and its notes, oldest first. `missed` are the ones that
 * did not arrive in runs before it, so that a cycle starting straight after doesn't hide them.
 * @returns {Promise<{ run: { id, priority, startedAt, endedAt, live } | null, notes: object[], missed: object[] }>}
 */
export async function memberNotes(teamDir, member) {
	const [newest, ...earlier] = await runsOf(teamDir, member);
	if (!newest) return { run: null, notes: [], missed: [] };
	const { dir, run } = newest;
	const live = await isLive(run);
	const missed = earlier
		.filter((e) => Date.now() - Date.parse(e.run.closedAt ?? e.run.startedAt) < REPORT_MISSED_MS)
		.flatMap((e) => readNotes(e.dir, 'pending', 'undelivered'))
		.sort((a, b) => a.sentAt.localeCompare(b.sentAt));
	// Pending first: a note taken between the two reads then shows twice, never not at all.
	const pending = readNotes(dir, 'pending', live ? 'waiting' : 'undelivered');
	const taken = readNotes(dir, 'taken', 'delivered');
	const seen = new Set(taken.map((n) => n.id));
	const notes = [...taken, ...pending.filter((n) => !seen.has(n.id))].sort((a, b) => a.sentAt.localeCompare(b.sentAt));
	const { id, priority, startedAt, closedAt } = run;
	return { run: { id, priority, startedAt, endedAt: closedAt ?? null, live }, notes, missed };
}

/**
 * Send a note to the cycle `member` is running now.
 * @param {Object} input
 * @param {string} input.from - a human member of the team
 * @param {string} input.text
 * @param {string} [input.runId] - the run the sender was looking at; refused if another is running
 * @param {boolean} [input.wrapUp] - also ask sub-agents the member is stuck behind to finish early
 * @param {'dashboard'|'command line'} [input.via]
 */
export async function sendNote(teamDir, { member, from, text, runId, wrapUp, via = 'dashboard' }) {
	const body = typeof text === 'string' ? text.trim() : '';
	if (!body) throw fail(400, 'A note needs some text');
	if (body.length > MAX_NOTE_CHARS) throw fail(400, `A note can be ${MAX_NOTE_CHARS} characters at most; send a message instead`);
	const roster = readJsonSync(join(teamDir, 'members.json'))?.members ?? [];
	const sender = roster.find((m) => m?.name === from);
	if (sender?.type !== 'human') throw fail(403, 'Only a human member can send a note to a running agent');

	const [newest] = await runsOf(teamDir, member);
	if (!newest || !(await isLive(newest.run))) throw fail(409, `${member} is not in a cycle now; send a message instead`);
	if (runId && runId !== newest.run.id) throw fail(409, `The cycle this note was for has ended; ${member} is in another one now`);

	const sentAt = new Date().toISOString();
	const id = `${sentAt.replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}`;
	const note = { id, from, via, text: body, sentAt, ...(wrapUp ? { wrapUp: true } : {}) };
	const file = join(newest.dir, 'pending', `${id}.json`);
	try {
		await writeJson(file, note);
	} catch (err) {
		if (err.code === 'ENOENT') throw fail(409, `${member}'s cycle has just ended; send a message instead`);
		throw err;
	}
	return { runId: newest.run.id, ...describeNote(note, 'waiting') };
}

// ─── The hook's side (sync: it is a process that lives for milliseconds) ───────

/** Whether a note may still wake the agent as it stops. Later ones wait for its next tool call. */
export function canWake(dir) {
	try {
		return statSync(join(dir, 'wakes')).size < MAX_WAKES;
	} catch {
		return true;
	}
}

/**
 * Take the pending notes, recording when and `during` what. Each comes back to one caller only.
 * `wakes` says they are to keep going an agent that was stopping.
 * @returns {object[]} oldest first
 */
export function takeNotes(dir, during, { wakes = false } = {}) {
	const taken = [];
	for (const name of listJson(join(dir, 'pending')).slice(0, TAKE_AT_ONCE)) {
		const file = join(dir, 'taken', name);
		try {
			renameSync(join(dir, 'pending', name), file);
		} catch {
			continue; // another hook has it
		}
		const note = readJsonSync(file);
		if (!note?.text) continue;
		Object.assign(note, { deliveredAt: new Date().toISOString(), during });
		taken.push(note);
		try {
			writeFileSync(file, JSON.stringify(note));
			appendLog(readJsonSync(join(dir, 'run.json'))?.log, `delivered ${note.deliveredAt} (${during})`, note);
		} catch {
			/* the note matters more than its record */
		}
	}
	if (wakes && taken.length > 0) appendFileSync(join(dir, 'wakes'), '.');
	return taken;
}

/** The note a sub-agent should be asked to wrap up for, once per sub-agent, or null. */
export function wrapUpFor(dir, agentId) {
	if (!SAFE_ID.test(agentId)) return null;
	for (const name of listJson(join(dir, 'pending'))) {
		const note = readJsonSync(join(dir, 'pending', name));
		if (!note?.wrapUp || Date.now() - Date.parse(note.sentAt) < WRAP_UP_AFTER_MS) continue;
		try {
			writeFileSync(join(dir, 'nudged', `${note.id}.${agentId}`), '', { flag: 'wx' });
			return note;
		} catch {
			/* asked already */
		}
	}
	return null;
}

/** Why a hook should stop waiting with the agent, or null to keep waiting. */
export function stopWaiting(dir, { token, taskIds, idleMs }) {
	const run = readJsonSync(join(dir, 'run.json'));
	if (!run || run.closedAt) return 'run over';
	try {
		if (readFileSync(join(dir, 'waiter'), 'utf-8') !== token) return 'replaced';
		if (Date.now() - statSync(run.log).mtimeMs > idleMs) return 'quiet';
	} catch {
		return 'unreadable';
	}
	let ended = [];
	try {
		ended = readFileSync(join(dir, 'ended'), 'utf-8').split('\n');
	} catch {
		/* nothing has ended yet */
	}
	return taskIds.some((id) => ended.includes(id)) ? 'task ended' : null;
}

/**
 * A `[NOTE]` block in the cycle's log. The text is indented so that no line of it can pass for one
 * of the log's own markers (logs.mjs reads exit codes and costs out of them).
 */
function appendLog(logFile, what, note) {
	if (!logFile) return;
	const text = note.text.replace(/^/gm, '    ');
	appendFileSync(logFile, `\n[NOTE] from ${note.from}, sent ${note.sentAt}, ${what}\n${text}\n`);
}
