import { mkdir, open, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runAgent } from '../agents/index.mjs';
import { memberSettings, resolveBaseSettings } from '../effort.mjs';
import { heldClaims, leftoversSince, readClaims, recordClaims, releaseClaims, snapshotDirty } from '../leftovers.mjs';
import { aboutSummary, addAbout, resolveAbout } from './about.mjs';
import {
	buildChatPrompt,
	buildDiscardCleanupPrompt,
	buildTranscriptMessage,
	buildWrapUpPrompt,
	recordedThrough,
} from './prompt.mjs';

/**
 * A chat no dashboard tab has looked at for this long is ended (and filed). An open pane polls
 * status every 15s, and a browser throttles a hidden tab's timers to about once a minute, so
 * ten minutes of silence means the tab is closed (or the laptop asleep), not just in the back.
 */
const UNWATCHED_SESSION_MS = 10 * 60 * 1000;

/**
 * A chat with no turn for this long is ended even with a tab open on it. Long enough for any
 * real pause to read or compose (a meeting, lunch); short enough that a tab forgotten overnight
 * still gets wrapped up the same day, so the member's cycles learn what was decided and the
 * chat's claims on the checkout don't sit for days. Continue picks the thread back up.
 */
const IDLE_SESSION_MS = 4 * 60 * 60 * 1000;

/** How long an ended chat is remembered, so a tab that comes back can be told what happened. */
const ENDED_KEEP_MS = 24 * 60 * 60 * 1000;

/** A cycle prompt file older than this is assumed orphaned by a killed runner, not in flight. */
const STALE_CYCLE_MS = 60 * 60 * 1000;

/** How often an open chat looks for a cycle of its member finishing. */
const CYCLE_POLL_MS = 5 * 1000;

/** How much of a cycle log's tail is read looking for the runner's exit marker. */
const LOG_TAIL_BYTES = 4096;

/** `runAgent` ends every log with this line — the one reliable "the cycle is over" marker. */
const EXIT_MARKER = /\[runner\] Agent exited with code (-?\d+)/g;

/**
 * Error with an HTTP status the dashboard can hand straight back to the client. `gone` rides
 * along on a 404/410 for a session that is no longer open (see ChatSessions.gone).
 */
function chatError(status, message, gone) {
	const err = new Error(message);
	err.status = status;
	if (gone) err.gone = gone;
	return err;
}

/** Only a well-formed transcript from the browser is used to seed a continued chat. */
function validTranscript(transcript) {
	return (
		Array.isArray(transcript) &&
		transcript.every(
			(t) =>
				t && (t.role === 'human' || t.role === 'member') && typeof t.text === 'string' && typeof t.at === 'string',
		)
	);
}


/** Who holds a chat's claims on the checkout (leftovers.mjs). */
const claimOwner = (session) => `chat:${session.member}:${session.id}`;

function makeSessionId() {
	const iso = new Date().toISOString().replace(/:/g, '-');
	const rand = Math.random().toString(36).slice(2, 6).padEnd(4, '0');
	return `${iso}-${rand}`;
}

/**
 * Resolve the `chat` section of teamos.config.json.
 *
 * Credentials are not a teamos concept — the Claude CLI reads its own env vars
 * (`CLAUDE_CODE_OAUTH_TOKEN`, falling back to `ANTHROPIC_API_KEY`) and the
 * runner simply inherits them. Chat follows the same rule, with one addition:
 * `chat.env` layers vars over the inherited ones for chat spawns only, so
 * conversation tokens can be billed to a different account than the cycles
 * running in the same process's environment. Values are `$VAR` references
 * resolved by `resolveEnvVars` before this sees them; anything still starting
 * with `$` means the variable is unset, and is dropped rather than exported
 * literally — an env var holding the string "$FOO" would fail authentication
 * in a way that reads like a CLI bug.
 */
export function resolveChatConfig(config = {}) {
	const chat = config.chat ?? {};
	const env = {};
	for (const [key, value] of Object.entries(chat.env ?? {})) {
		if (typeof value !== 'string' || value.startsWith('$')) {
			console.warn(`[chat] chat.env.${key} is unresolved — falling back to the inherited environment.`);
			continue;
		}
		env[key] = value;
	}
	// `chat.model` / `chat.effort` sit where the CLI flags sit for the runner; the member's profile
	// still overrides them per turn (see effort.mjs).
	return { agent: chat.agent || config.agent || 'claude', env, ...resolveBaseSettings(config, chat) };
}

/**
 * Is a scheduled cycle for this member running right now?
 *
 * There is no runner-side registry to ask, and chat deliberately starts no
 * coordination protocol with the runner (see teamos/docs/chat.md). What does
 * exist is a side effect: `runAgent` writes `<member>.<priority>.<ts>.prompt.md`
 * next to the cycle log before spawning and unlinks it in a `finally`. Its
 * presence is therefore "an agent is running for this member", and a file left
 * behind by a killed runner ages out. This is an indicator for the human, not
 * a lock — nothing branches on it.
 */
export async function detectMidCycle(teamDir, member) {
	const logsDir = join(teamDir, '.logs');
	const prefix = `${member}.`;
	let entries;
	try {
		entries = await readdir(logsDir);
	} catch {
		return { midCycle: false };
	}
	let newest = null;
	for (const entry of entries) {
		if (!entry.startsWith(prefix) || !entry.endsWith('.prompt.md')) continue;
		const mtimeMs = await stat(join(logsDir, entry))
			.then((s) => s.mtimeMs)
			.catch(() => null);
		if (mtimeMs === null || Date.now() - mtimeMs > STALE_CYCLE_MS) continue;
		if (!newest || mtimeMs > newest) newest = mtimeMs;
	}
	return newest ? { midCycle: true, since: new Date(newest).toISOString() } : { midCycle: false };
}

/** The cycle prompt files currently sitting next to the logs for this member. */
async function liveCyclePrompts(teamDir, member) {
	const logsDir = join(teamDir, '.logs');
	const prefix = `${member}.`;
	const entries = await readdir(logsDir).catch(() => []);
	return entries.filter((e) => e.startsWith(prefix) && e.endsWith('.prompt.md'));
}

/**
 * Read the exit code the runner recorded at the end of a cycle log.
 *
 * `runAgent` closes every log with `[runner] Agent exited with code <n>`,
 * written in the same `settle()` that resolves the run — so the marker's
 * presence means the cycle is genuinely over, not merely that its prompt file
 * vanished. Only the tail is read: a cycle log can be megabytes.
 */
export async function readCycleExit(logFile) {
	let handle;
	try {
		handle = await open(logFile, 'r');
		const { size } = await handle.stat();
		const start = Math.max(0, size - LOG_TAIL_BYTES);
		const buf = Buffer.alloc(Math.min(size, LOG_TAIL_BYTES));
		await handle.read(buf, 0, buf.length, start);
		const tail = buf.toString('utf-8');
		let match;
		let last = null;
		EXIT_MARKER.lastIndex = 0;
		while ((match = EXIT_MARKER.exec(tail)) !== null) last = match[1];
		return last === null ? null : Number(last);
	} catch {
		return null;
	} finally {
		await handle?.close().catch(() => {});
	}
}

/**
 * Which of the member's own files were written since `sinceMs`.
 *
 * Mtimes, not content hashes or a change journal: the question a chat needs
 * answered is "is what I said ten minutes ago still true?", and a file the
 * other instance rewrote to the same bytes is not a case worth the extra cost.
 * Coarse in the other direction too — a cycle that touches `state.md` marks it
 * changed whether or not the change matters to this conversation. That is the
 * right way to be wrong here: the remedy is a re-read, which is cheap.
 *
 * Only the member's directory is walked. The team-wide files (org, memos,
 * projects, roster) are reassembled into every turn's prompt anyway, so the
 * instance already sees them fresh.
 */
export async function changedFilesSince(teamDir, member, sinceMs) {
	const memberDir = join(teamDir, 'members', member);
	const entries = await readdir(memberDir, { withFileTypes: true }).catch(() => []);
	const changed = [];
	for (const entry of entries) {
		if (!entry.isFile()) continue;
		const mtimeMs = await stat(join(memberDir, entry.name))
			.then((s) => s.mtimeMs)
			.catch(() => null);
		if (mtimeMs !== null && mtimeMs > sinceMs) changed.push(`team/members/${member}/${entry.name}`);
	}
	return changed.sort();
}

/**
 * Live chat sessions, held in the dashboard process.
 *
 * A session is a transcript plus at most one running agent. Every turn spawns
 * a fresh agent through the same `runAgent` the cycle path uses, with the same
 * tools — members are stateless between cycles, so an instance handed the
 * manifest and state *is* the member, and the transcript carried in the prompt
 * is the session's only memory.
 *
 * A chat and a scheduled cycle for the same member may run at the same time.
 * Neither waits for the other: the guard against two instances clobbering each
 * other is the file tools' own optimistic concurrency, plus telling the chat
 * instance plainly that it is the second one (`agent-rules/chat.md`). What
 * this class adds is awareness — it watches for a cycle finishing and tells
 * both the human and the next turn which files moved underneath them.
 *
 * Open sessions are also written to `.logs/chat/sessions/<id>.json` after every change and read
 * back on startup, so restarting the dashboard (every deploy) no longer drops a chat unfiled.
 * An ended chat's file is rewritten as its record — why it ended, when, what it was archived
 * as — and kept for a day, so a tab that comes back to a swept chat is told what happened and
 * can continue it. The record is written before the wrap-up starts: a restart can lose a
 * wrap-up in flight, but can never run one twice.
 */
export class ChatSessions {
	/**
	 * @param {Object} opts
	 * @param {string} opts.teamDir
	 * @param {string} opts.repoRoot - cwd for spawned agents (the host project root)
	 * @param {Object} opts.adapters - { messaging, tasks, schedule }
	 * @param {Object} [opts.config] - parsed teamos.config.json
	 */
	constructor({ teamDir, repoRoot, adapters, config }) {
		this.teamDir = teamDir;
		this.repoRoot = repoRoot;
		this.adapters = adapters ?? {};
		this.chatConfig = resolveChatConfig(config);
		// A chat spawn now carries the same MCP servers a cycle does, so it needs
		// the same context: `.mcp.json` interpolates these into the teamos-tools
		// server's env, and an unset TEAMOS_MEMBER_NAME would point the member's
		// own tools at nobody.
		this.mcpContext = {
			teamDir,
			memberName: null,
			messagingAdapterName: config?.messaging?.adapter || 'file',
			tasksAdapterName: config?.tasks?.adapter || 'file',
			scheduleAdapterName: config?.schedule?.adapter || 'file',
			triggersAdapterName: config?.triggers?.adapter || 'file',
			watchesAdapterName: config?.watches?.adapter || 'file',
		};
		/** @type {Map<string, Object>} */
		this.sessions = new Map();
		/** Recently ended chats by id: what a tab asking after one is told (see gone()). */
		this.ended = new Map();
		/** Background wrap-up turns of ended chats (see end()). */
		this.wrapUps = new Set();
		this.cycleTimer = null;
		this.stateDir = join(teamDir, '.logs', 'chat', 'sessions');
		/** Per-session write chains, so a session's file is written in the order it changed. */
		this.writes = new Map();
		this.restoring = null;
	}

	/** Resolves once sessions saved by an earlier dashboard process are back. Idempotent. */
	ready() {
		this.restoring ??= this._restore();
		return this.restoring;
	}

	/**
	 * Read back what the last dashboard process left in `.logs/chat/sessions/`. An open session
	 * comes back idle, and counts as just seen so an open tab has a poll's grace to claim it; a
	 * turn that was running when the process died is lost, but the human's side of it was saved
	 * before the spawn. An ended one comes back as a record only — its wrap-up was started (or
	 * lost) by the process that ended it, and is never started again here.
	 */
	async _restore() {
		const entries = await readdir(this.stateDir).catch(() => []);
		for (const entry of entries) {
			if (!entry.endsWith('.json')) continue;
			const file = join(this.stateDir, entry);
			let saved;
			try {
				saved = JSON.parse(await readFile(file, 'utf-8'));
				if (!saved?.id || !saved.member || !validTranscript(saved.transcript)) throw new Error('malformed');
			} catch (err) {
				console.warn(`[chat] ignoring saved chat ${entry}: ${err.message}`);
				continue;
			}
			if (saved.endedAt) {
				if (Date.now() - Date.parse(saved.endedAt) > ENDED_KEEP_MS) {
					await unlink(file).catch(() => {});
					continue;
				}
				// The process running its wrap-up died; say so rather than "running" forever.
				if (saved.wrapUp === 'running') saved.wrapUp = 'interrupted';
				this.ended.set(saved.id, saved);
				continue;
			}
			if (this.find(saved.member)) continue; // two open for one member can't happen; keep the first
			this.sessions.set(saved.id, {
				...saved,
				breaks: saved.breaks ?? [],
				about: saved.about ?? [],
				cycleCompletions: saved.cycleCompletions ?? [],
				lastSeenMs: Date.now(),
				busy: false,
				abort: null,
				cyclePrompts: new Set(await liveCyclePrompts(this.teamDir, saved.member)),
				listeners: new Set(),
			});
		}
		this._syncWatcher();
	}

	/**
	 * Queue a write of `data` to the session's file. The snapshot is taken now, and writes for
	 * one session land in order, so a turn finishing can't overwrite the record end() wrote.
	 * Write-then-rename, so a crash mid-write leaves the previous version, not half a file.
	 */
	_write(id, data) {
		const file = join(this.stateDir, `${id}.json`);
		const text = data === null ? null : JSON.stringify(data, null, '\t');
		const next = (this.writes.get(id) ?? Promise.resolve())
			.then(async () => {
				if (text === null) return unlink(file).catch(() => {});
				await mkdir(this.stateDir, { recursive: true });
				await writeFile(`${file}.tmp`, text, 'utf-8');
				await rename(`${file}.tmp`, file);
			})
			.catch((err) => console.error(`[chat] could not save chat ${id}: ${err.message}`));
		this.writes.set(id, next);
		next.finally(() => {
			if (this.writes.get(id) === next) this.writes.delete(id);
		});
		return next;
	}

	/** Save an open session. A session already ended is left to its record. */
	_save(session) {
		if (this.sessions.get(session.id) !== session) return Promise.resolve();
		const { id, member, title, human, startedAt, startedAtMs, lastActiveAt, transcript, breaks, logFile } = session;
		return this._write(id, {
			id,
			member,
			title,
			human,
			startedAt,
			startedAtMs,
			lastActiveAt,
			transcript,
			breaks,
			about: session.about,
			continues: session.continues ?? null,
			logFile,
			cycleCompletions: session.cycleCompletions,
		});
	}

	/**
	 * Start/stop the cycle watcher with the first/last open session. The timer
	 * is unref'd so it never holds the process open — this runs inside the
	 * dashboard, and a poll is not a reason to stay alive.
	 */
	_syncWatcher() {
		if (this.sessions.size > 0 && !this.cycleTimer) {
			this.cycleTimer = setInterval(() => {
				this.pollCycles().catch((err) => console.error(`[chat] cycle watch failed: ${err.message}`));
				// The sweep rides the same tick, so a chat whose tab closed is wrapped up within
				// minutes rather than whenever someone next opens a chat pane.
				this.sweepIdle().catch((err) => console.error(`[chat] idle sweep failed: ${err.message}`));
			}, CYCLE_POLL_MS);
			this.cycleTimer.unref?.();
		} else if (this.sessions.size === 0 && this.cycleTimer) {
			clearInterval(this.cycleTimer);
			this.cycleTimer = null;
		}
	}

	/** Subscribe to a session's out-of-band events (a cycle finishing). */
	_emit(session, event) {
		for (const listener of session.listeners) {
			try {
				listener(event);
			} catch {
				/* a dead SSE stream must not break the watcher */
			}
		}
	}

	/**
	 * Look for cycles of each open chat's member finishing.
	 *
	 * The runner keeps no registry to subscribe to, so this watches the same
	 * side effect `detectMidCycle` reads: a cycle's `<member>.<priority>.<ts>.prompt.md`
	 * is written before the spawn and unlinked in a `finally`. A prompt file
	 * this session had seen and that is now gone means that cycle ended; the
	 * sibling `.log` is then checked for `runAgent`'s exit marker, so a file
	 * removed by hand or by a log sweep does not masquerade as a completion.
	 *
	 * A cycle that starts and finishes entirely between two polls is missed.
	 * That is acceptable: the changed-file list handed to the next turn is
	 * computed from mtimes against the chat's start, not from these events, so
	 * the instance still finds out — it just doesn't get a banner.
	 */
	async pollCycles() {
		for (const session of [...this.sessions.values()]) {
			await this._pollSessionCycles(session).catch(() => {});
		}
	}

	async _pollSessionCycles(session) {
		const live = new Set(await liveCyclePrompts(this.teamDir, session.member));
		const found = [];
		for (const name of [...session.cyclePrompts]) {
			if (live.has(name)) continue;
			session.cyclePrompts.delete(name);
			const logFile = join(this.teamDir, '.logs', name.replace(/\.prompt\.md$/, '.log'));
			const exitCode = await readCycleExit(logFile);
			if (exitCode === null) continue; // gone, but never finished — not a completion
			const completion = { at: new Date().toISOString(), exitCode };
			session.cycleCompletions.push(completion);
			this._save(session);
			found.push(completion);
			this._emit(session, { kind: 'cycle', event: 'completed', exitCode, at: completion.at });
		}
		for (const name of live) session.cyclePrompts.add(name);
		return found;
	}

	async _lookupMember(name) {
		const raw = await readFile(join(this.teamDir, 'members.json'), 'utf-8').catch(() => null);
		if (!raw) throw chatError(500, 'team/members.json is unreadable — cannot start a chat.');
		let members = [];
		try {
			members = JSON.parse(raw).members ?? [];
		} catch {
			throw chatError(500, 'team/members.json is not valid JSON — cannot start a chat.');
		}
		const match = members.find((m) => m?.name === name);
		if (!match) throw chatError(404, `Member "${name}" is not in members.json.`);
		return match;
	}

	find(member) {
		for (const session of this.sessions.values()) {
			if (session.member === member) return session;
		}
		return null;
	}

	/**
	 * An open session. One that has ended is a 410 carrying what happened to it; one this
	 * dashboard has no record of is a 404 — it ended more than a day ago, or its state was lost.
	 * Either way the browser still holds the conversation and can continue it.
	 */
	get(id) {
		const session = this.sessions.get(id);
		if (session) return session;
		const gone = this.gone(id);
		if (gone.reason === 'unknown') {
			throw chatError(404, 'This dashboard has no record of that chat — it may have been lost in a restart.', gone);
		}
		throw chatError(410, 'This chat has ended.', gone);
	}

	/** Mark an open session as looked at: the pane's status poll is the heartbeat. */
	touch(id) {
		const session = this.sessions.get(id);
		if (session) session.lastSeenMs = Date.now();
		return !!session;
	}

	/**
	 * What happened to a session that is no longer open, in the shape the pane shows. The
	 * transcript is left out; the continue path reads it from the record itself.
	 */
	gone(id) {
		const record = this.ended.get(id);
		if (!record) return { id, reason: 'unknown' };
		const { transcript, breaks, about, continues, title, startedAtMs, logFile, ...rest } = record;
		return { ...rest, turns: transcript.length };
	}

	summarize(session) {
		return {
			id: session.id,
			member: session.member,
			human: session.human,
			startedAt: session.startedAt,
			lastActiveAt: session.lastActiveAt,
			busy: session.busy,
			transcript: session.transcript,
			breaks: session.breaks,
			about: aboutSummary(session.about),
			continues: session.continues ?? null,
			cycleCompletions: session.cycleCompletions,
		};
	}

	/**
	 * Start a session. One open chat per member: a second one would mean two
	 * transcripts of the same member diverging in parallel and two agents
	 * billing the account, and there is no merge story for either. The human
	 * ends the first chat or joins nothing.
	 *
	 * A cycle already in flight is no reason to refuse — the chat opens beside
	 * it. The prompt files live at that moment are recorded so the watcher can
	 * tell the human when the cycle it was already running finishes.
	 *
	 * `continueFrom` starts the session as a continuation of one that has ended: its transcript
	 * is carried over, so the member picks up the thread, with a break marking where it resumed.
	 * The dashboard's own record of the earlier chat is preferred; with none (the record aged
	 * out, or was lost) the `transcript` the browser still holds is used instead. A break after
	 * a wrap-up tells both the member and this chat's own wrap-up that everything above it is
	 * already recorded, so ending the continuation records only what is new.
	 *
	 * `about` names a message or a task the human wants to talk about (about.mjs), which also
	 * decides who the chat is with, so `member` may be left out. When that member's chat is
	 * already open it is the one returned, with the item added to it.
	 */
	async create({ member, human, continueFrom, transcript, about }) {
		await this.ready();
		await this.sweepIdle();
		if (!human) throw chatError(400, 'A chat needs a human identity — pick who you are in the dashboard first.');
		let opened = null;
		if (about) {
			const { partner, item } = await resolveAbout(about, { human, teamDir: this.teamDir, adapters: this.adapters });
			if (member && member !== partner) throw chatError(400, `That is a question for ${partner}, not ${member}.`);
			member = partner;
			opened = item;
		}
		const entry = await this._lookupMember(member);
		// Nothing below awaits until the session is registered, so two requests can't both open one.
		const cyclePrompts = new Set(await liveCyclePrompts(this.teamDir, member));
		const existing = this.find(member);
		if (existing && opened && existing.human !== human) {
			throw chatError(409, `${existing.human} has a chat open with ${member}. Yours can start when that one ends.`);
		}
		if (existing && opened) {
			existing.about = addAbout(existing.about, opened);
			existing.lastSeenMs = Date.now();
			await this._save(existing);
			return existing;
		}
		if (existing) {
			throw chatError(409, `A chat with ${member} is already open (started ${existing.startedAt}). End it first.`);
		}
		let seed = { transcript: [], breaks: [], about: [], continues: null };
		if (continueFrom) {
			if (this.sessions.has(continueFrom)) throw chatError(409, 'That chat is still open — carry on in it.');
			const record = this.ended.get(continueFrom);
			if (record && record.member !== member) throw chatError(400, `That chat was with ${record.member}, not ${member}.`);
			const earlier = record?.transcript ?? (validTranscript(transcript) ? transcript : []);
			const at = new Date().toISOString();
			seed = {
				transcript: [...earlier],
				breaks:
					earlier.length > 0
						? [...(record?.breaks ?? []), { index: earlier.length, at, wrappedUp: record?.wrappedUp ?? false }]
						: [],
				about: record?.about ?? [],
				continues: { id: continueFrom, messageId: record?.threadMessageId ?? null, at },
			};
		}
		const session = {
			id: makeSessionId(),
			member,
			title: entry.title ?? '',
			human,
			startedAt: new Date().toISOString(),
			startedAtMs: Date.now(),
			lastActiveAt: new Date().toISOString(),
			/** Last time a dashboard tab polled or used this chat; the idle sweep's first clock. */
			lastSeenMs: Date.now(),
			transcript: seed.transcript,
			/** Where a continued chat resumed an earlier one (see renderTranscript). */
			breaks: seed.breaks,
			/** What the human opened it on (about.mjs), oldest first. */
			about: opened ? addAbout(seed.about, opened) : seed.about,
			continues: seed.continues,
			busy: false,
			abort: null,
			logFile: null,
			/** Cycle prompt files seen live; one disappearing is a cycle ending. */
			cyclePrompts,
			cycleCompletions: [],
			/** Attached SSE writers — the running turn, when there is one. */
			listeners: new Set(),
		};
		this.sessions.set(session.id, session);
		this._syncWatcher();
		await this._save(session);
		return session;
	}

	/**
	 * Run one turn. `onEvent` receives the agent's stream events as they
	 * arrive; `signal` aborts the turn (the client hung up), which tree-kills
	 * the child rather than leaving it to bill out the idle timeout.
	 *
	 * The human's turn is recorded even when the agent fails, so a crashed turn
	 * still shows up in the filed transcript instead of silently vanishing.
	 *
	 * Each turn is handed the member files written since the chat opened. The
	 * sections above them in the prompt are rebuilt every turn and are already
	 * current; what goes stale is the conversation, so the list exists to tell
	 * the instance which of its own earlier answers to distrust.
	 */
	async turn(id, text, { onEvent, signal } = {}) {
		await this.ready();
		const session = this.get(id);
		session.lastSeenMs = Date.now();
		if (session.busy) throw chatError(409, 'This chat is still working on the previous turn.');
		const said = (text ?? '').trim();
		if (!said) throw chatError(400, 'Nothing to send.');

		// Catch a cycle that ended since the last poll before the prompt is
		// built, so the turn about to run sees it rather than the one after.
		await this._pollSessionCycles(session).catch(() => {});
		const changedFiles = await changedFilesSince(this.teamDir, session.member, session.startedAtMs);

		const prompt = await buildChatPrompt(
			{ name: session.member, title: session.title },
			this.teamDir,
			this.adapters,
			{ human: session.human, transcript: session.transcript, breaks: session.breaks, about: session.about, changedFiles },
		);
		session.transcript.push({ role: 'human', text: said, at: new Date().toISOString() });
		session.lastActiveAt = new Date().toISOString();
		await this._save(session);

		if (!session.logFile) {
			const chatLogs = join(this.teamDir, '.logs', 'chat');
			await mkdir(chatLogs, { recursive: true });
			session.logFile = join(chatLogs, `${session.member}.${session.id}.log`);
		}

		const reply = [];
		let result = '';
		const collect = (event) => {
			if (event.kind === 'text' && event.content) reply.push(event.content);
			if (event.kind === 'result' && event.content) result = event.content;
			onEvent?.(event);
		};

		// One turn at a time. The controller is kept on the session so ending the
		// chat (or a sweep) kills a turn still in flight instead of orphaning it.
		const controller = new AbortController();
		signal?.addEventListener('abort', () => controller.abort(), { once: true });
		if (signal?.aborted) controller.abort();
		session.busy = true;
		session.abort = () => controller.abort();
		// While the turn is streaming it is also the chat's live channel to the
		// browser, so the cycle watcher's events ride out on it.
		session.listeners.add(collect);
		let exitCode = 1;
		// What this turn changes in the checkout is the chat's: claimed, so the runner doesn't hand
		// it to a cycle running meanwhile, and resolved when the chat ends (see end()).
		const treeBefore = snapshotDirty(this.repoRoot, this.teamDir);
		try {
			exitCode = await runAgent(
				this.chatConfig.agent,
				prompt,
				this.repoRoot,
				session.logFile,
				{ ...this.mcpContext, memberName: session.member },
				{
					// Same tools a cycle gets. A chat instance is the member, and a
					// member that cannot act has to file everything for its next self
					// — see teamos/docs/chat.md.
					agentOptions: {
						task: `${session.human} says:\n\n${said}`,
						...(await memberSettings(this.teamDir, session.member, this.chatConfig)),
					},
					env: this.chatConfig.env,
					onEvent: collect,
					signal: controller.signal,
					quiet: true,
				},
			);
		} finally {
			if (treeBefore) {
				const after = snapshotDirty(this.repoRoot, this.teamDir);
				await recordClaims(this.teamDir, claimOwner(session), leftoversSince(treeBefore, after), after).catch((err) => {
					console.error(`[chat] could not record ${session.member}'s changes: ${err.message}`);
				});
			}
			session.listeners.delete(collect);
			session.busy = false;
			session.abort = null;
			session.lastActiveAt = new Date().toISOString();
			session.lastSeenMs = Date.now();
		}

		// The final `result` event repeats the last assistant text, so it is only
		// used when nothing streamed (an agent that answered in one shot).
		const answer = reply.join('').trim() || result.trim();
		if (answer) {
			session.transcript.push({ role: 'member', text: answer, at: new Date().toISOString() });
		}
		await this._save(session);
		return { exitCode, answer };
	}

	/**
	 * End a session. A chat is a session of the member, so it ends like one: a last turn wraps up
	 * into the member's state and todos and resolves what it left uncommitted (see _wrapUp). That
	 * turn runs in the background, because it takes minutes and closing the chat must not wait.
	 *
	 * The transcript is filed as the record — a message from the human, archived straight away
	 * rather than left in the inbox, so the member's next cycle isn't woken to re-read a
	 * conversation it already absorbed. `persist: false` discards the chat: nothing is recorded,
	 * but edits it made to the checkout are still resolved. A chat with nothing said since its
	 * last wrap-up (an empty one, or a continuation nobody spoke in) does nothing.
	 *
	 * Either way the session leaves a record in `ended` (see gone()), written before the wrap-up
	 * starts. `idle` is set by the sweep: which clock ran out, and how long since the last turn.
	 */
	async end(id, { persist = true, idle = null } = {}) {
		await this.ready();
		const session = this.get(id);
		this.sessions.delete(id);
		this._syncWatcher();
		if (session.abort) session.abort();

		const fresh = session.transcript.length > recordedThrough(session.breaks);
		const record = {
			id,
			member: session.member,
			title: session.title,
			human: session.human,
			startedAt: session.startedAt,
			startedAtMs: session.startedAtMs,
			lastActiveAt: session.lastActiveAt,
			endedAt: new Date().toISOString(),
			reason: idle ? 'idle' : persist ? 'ended' : 'discarded',
			idle,
			/** Whether this ending records the chat: a continuation of it starts after a wrap-up. */
			wrappedUp: persist && fresh,
			wrapUp: fresh ? 'running' : 'none',
			messageId: null,
			/** The latest archived part of this conversation, for a continuation to reply to. */
			threadMessageId: session.continues?.messageId ?? null,
			transcript: session.transcript,
			breaks: session.breaks,
			about: session.about,
			continues: session.continues ?? null,
			logFile: session.logFile,
		};
		this.ended.set(id, record);
		await this._write(id, record);
		if (!fresh) return { persisted: false, wrappingUp: false };

		const wrapUp = this._wrapUp(session, { discard: !persist })
			.then((ran) => {
				record.wrapUp = ran ? 'done' : 'none';
			})
			.catch((err) => {
				record.wrapUp = 'failed';
				console.error(`[chat] wrap-up for ${session.member} failed: ${err.message}`);
			})
			.finally(() => {
				this.wrapUps.delete(wrapUp);
				this._write(id, record);
			});
		this.wrapUps.add(wrapUp);

		if (!persist || !this.adapters.messaging) return { persisted: false, wrappingUp: true };
		const message = buildTranscriptMessage({
			member: session.member,
			human: session.human,
			transcript: session.transcript,
			breaks: session.breaks,
			about: session.about,
			replyTo: session.continues?.messageId ?? undefined,
			startedAt: session.startedAt,
			endedAt: record.endedAt,
		});
		const { id: messageId } = await this.adapters.messaging.sendMessage(message, { isRecord: true });
		await this.adapters.messaging.archiveMessage(session.member, messageId);
		record.messageId = messageId;
		record.threadMessageId = messageId;
		await this._write(id, record);
		return { persisted: true, messageId, wrappingUp: true };
	}

	/** Resolves once every background wrap-up has finished (tests, shutdown). */
	async settled() {
		await Promise.all([...this.wrapUps]);
		await Promise.all([...this.writes.values()]);
	}

	/**
	 * The chat's last turn. A kept chat records what was decided into state and todos, keeps its
	 * promises, and resolves the checkout paths it still claims; a discarded one only resolves
	 * the paths, and only runs if there are any. Claims are released afterwards either way, and
	 * whatever is still uncommitted is logged for a person.
	 */
	async _wrapUp(session, { discard }) {
		const owner = claimOwner(session);
		try {
			const held = heldClaims(await readClaims(this.teamDir), owner, snapshotDirty(this.repoRoot, this.teamDir));
			if (discard && held.length === 0) return false;
			const task = discard
				? buildDiscardCleanupPrompt({ human: session.human, leftovers: held })
				: buildWrapUpPrompt({
						human: session.human,
						leftovers: held,
						continued: recordedThrough(session.breaks) > 0,
					});
			const prompt = await buildChatPrompt({ name: session.member, title: session.title }, this.teamDir, this.adapters, {
				human: session.human,
				transcript: session.transcript,
				breaks: session.breaks,
				about: session.about,
				changedFiles: [],
			});
			await runAgent(
				this.chatConfig.agent,
				prompt,
				this.repoRoot,
				session.logFile ?? join(this.teamDir, '.logs', 'chat', `${session.member}.${session.id}.log`),
				{ ...this.mcpContext, memberName: session.member },
				{
					agentOptions: { task, ...(await memberSettings(this.teamDir, session.member, this.chatConfig)) },
					env: this.chatConfig.env,
					quiet: true,
				},
			);
			const still = heldClaims(await readClaims(this.teamDir), owner, snapshotDirty(this.repoRoot, this.teamDir));
			if (still.length > 0) {
				console.warn(`[chat] ${session.member}'s chat still left: ${still.map((l) => l.path).join(', ')}`);
			}
			return true;
		} finally {
			await releaseClaims(this.teamDir, owner);
		}
	}

	/**
	 * End the chats nobody is using: no tab has polled one for UNWATCHED_SESSION_MS (closed),
	 * or it has had no turn for IDLE_SESSION_MS (open, but forgotten). A turn in flight is never
	 * swept. Ended records older than ENDED_KEEP_MS are dropped here too.
	 */
	async sweepIdle() {
		await this.ready();
		const now = Date.now();
		for (const session of [...this.sessions.values()]) {
			if (session.busy) continue;
			const quietMs = now - Date.parse(session.lastActiveAt);
			const unwatched = now - session.lastSeenMs > UNWATCHED_SESSION_MS;
			if (!unwatched && quietMs <= IDLE_SESSION_MS) continue;
			if (!this.sessions.has(session.id)) continue; // a concurrent sweep got there first
			const idle = { kind: unwatched ? 'unwatched' : 'quiet', minutes: Math.round(quietMs / 60000) };
			await this.end(session.id, { idle }).catch((err) => {
				if (err.status !== 410) console.error(`[chat] failed to file idle session ${session.id}: ${err.message}`);
			});
		}
		for (const [id, record] of this.ended) {
			if (now - Date.parse(record.endedAt) <= ENDED_KEEP_MS) continue;
			this.ended.delete(id);
			this._write(id, null);
		}
	}

	/**
	 * The pane polls this. `midCycle` is informational — chat neither waits for
	 * a cycle nor holds one up. `changedFiles` and the session's
	 * `cycleCompletions` are what tell the human the ground moved while they
	 * were typing; the same list goes into the next turn's prompt.
	 *
	 * `sessionId` is the chat the asking tab has open. The poll doubles as that chat's heartbeat
	 * (touched before the sweep, so a watched chat is never swept for being unwatched), and if
	 * the chat has gone, `gone` says what happened to it.
	 */
	async status(member, { sessionId } = {}) {
		await this.ready();
		if (sessionId) this.touch(sessionId);
		await this.sweepIdle();
		const session = this.find(member);
		if (session) await this._pollSessionCycles(session).catch(() => {});
		return {
			...(await detectMidCycle(this.teamDir, member)),
			session: session ? this.summarize(session) : null,
			gone: sessionId && !this.sessions.has(sessionId) ? this.gone(sessionId) : null,
			changedFiles: session ? await changedFilesSince(this.teamDir, member, session.startedAtMs) : [],
		};
	}
}
