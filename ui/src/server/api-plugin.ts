import { constants } from 'node:fs';
import { access, mkdir, readFile, readdir, rm, stat, unlink, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import type { Plugin } from 'vite';
import { type DashboardViews, dashboardRoute } from './dashboards.js';

/** What a message to a human wants from them; see teamos/docs/messages.md. Absent = untagged. */
interface AskState {
	ask?: 'decide' | 'fyi';
	default?: string;
	defaultBy?: string;
	resolves?: string;
	resolvedBy?: string;
	resolvedAt?: string;
	resolution?: 'answered' | 'default-applied' | 'withdrawn';
	/** decide only: the sender paged the human's phone. */
	urgent?: boolean;
}

interface MessageSummary extends AskState {
	id: string;
	from: string;
	to: string[];
	cc?: string[];
	subject: string;
	sentAt: string;
	projectCode?: string;
	hasParent: boolean;
	supersedes?: string[];
	supersededBy?: string;
}

type MailBox = 'inbox' | 'sent' | 'archives';

/** One message as it appears inside a thread group — no body; bodies are fetched on open. */
interface ThreadMessage extends AskState {
	id: string;
	from: string;
	to: string[];
	cc?: string[];
	subject: string;
	sentAt: string;
	replyTo?: string;
	projectCode?: string;
	supersedes?: string[];
	supersededBy?: string;
	/** Which of this member's mailboxes hold the id. Empty = ancestor pulled in for context only. */
	boxes: MailBox[];
	/** Reply distance from the root of its own chain. */
	depth: number;
}

interface Thread {
	/** Earliest message in the group — stable enough to key a selection on. */
	id: string;
	subject: string;
	participants: string[];
	projectCodes: string[];
	messageCount: number;
	inboxCount: number;
	sentCount: number;
	archiveCount: number;
	firstAt: string;
	lastAt: string;
	lastFrom: string;
	preview: string;
	messages: ThreadMessage[];
}

interface Message extends AskState {
	id: string;
	from: string;
	to: string[];
	cc?: string[];
	subject: string;
	sentAt: string;
	replyTo?: string;
	supersedes?: string[];
	supersededBy?: string;
	projectCode?: string;
	body: string;
	parent?: Message;
}

interface MessagingAdapter {
	hasMessages(member: string): Promise<boolean>;
	sendMessage(args: {
		from: string;
		to: string[];
		cc?: string[];
		subject?: string;
		body: string;
		replyTo?: string;
		projectCode?: string;
		effort?: string;
		ask?: string;
		default?: string;
		defaultBy?: string;
		resolves?: string;
		urgent?: boolean;
	}): Promise<{ id: string; sentAt: string }>;
	supersedeMessage(args: {
		from: string;
		supersedes: string[];
		to: string[];
		cc?: string[];
		subject?: string;
		body: string;
		replyTo?: string;
		projectCode?: string;
		ask?: string;
		default?: string;
		defaultBy?: string;
		resolves?: string;
		urgent?: boolean;
	}): Promise<{ id: string; sentAt: string; supersededIds: string[]; unreadRemoved: number; alreadyDelivered: number }>;
	readMessage(id: string, opts?: { inlineParent?: boolean }): Promise<Message>;
	listInbox(member: string): Promise<MessageSummary[]>;
	listSent(member: string, opts?: { to?: string[] }): Promise<MessageSummary[]>;
	listArchives(member: string): Promise<MessageSummary[]>;
	archiveMessage(member: string, id: string): Promise<void>;
	unarchiveMessage(member: string, id: string): Promise<void>;
	deleteInboxMessage(member: string, id: string): Promise<void>;
	deleteArchivedMessage(member: string, id: string): Promise<void>;
}

/** See scripts/lib/tasks/index.mjs. `from` is set on an item another member assigned. */
interface TodoItem {
	id: string;
	title: string;
	priority: string;
	status?: 'blocked';
	from?: string;
	messageId?: string;
	defaultBy?: string;
	[field: string]: unknown;
}

interface TasksAdapter {
	listTodos(member: string): Promise<TodoItem[]>;
	addTodo(member: string, input: object): Promise<{ id: string }>;
	updateTodo(member: string, id: string, patch: object): Promise<void>;
	removeTodo(member: string, id: string): Promise<void>;
	completeTodo(member: string, id: string, options?: { answer?: string; by?: string }): Promise<{ messageId?: string }>;
	assignTodo(from: string, input: object): Promise<{ id: string }>;
	closeAssignedTodo(
		from: string,
		input: { member: string; id: string; outcome: string; note?: string },
	): Promise<{ messageId?: string }>;
}

interface ScheduleEvent {
	id: string;
	title: string;
	description?: string;
	time: string;
	recurrence?: { frequency: 'daily' | 'weekly' | 'monthly'; interval: number; endDate?: string };
	projectCode?: string;
	effort?: string;
	isDue?: boolean;
}

interface ScheduleAdapter {
	listEvents(member: string): Promise<ScheduleEvent[]>;
	addEvent(
		member: string,
		input: {
			title: string;
			time: string;
			description?: string;
			recurrence?: { frequency: string; interval: number; endDate?: string };
			projectCode?: string;
			effort?: string;
		},
	): Promise<{ id: string }>;
	updateEvent(
		member: string,
		id: string,
		patch: {
			title?: string;
			description?: string;
			time?: string;
			recurrence?: { frequency: string; interval: number; endDate?: string } | null;
			projectCode?: string;
			effort?: string | null;
		},
	): Promise<void>;
	removeEvent(member: string, id: string): Promise<void>;
}

interface ChatTranscriptEntry {
	role: 'human' | 'member';
	text: string;
	at: string;
}

interface ChatSessionInfo {
	id: string;
	member: string;
	human: string;
	startedAt: string;
	lastActiveAt: string;
	busy: boolean;
	transcript: ChatTranscriptEntry[];
	/** Where a continued chat resumed an earlier one. */
	breaks: { index: number; at: string; wrappedUp: boolean }[];
	continues: { id: string; messageId: string | null; at: string } | null;
	/** Messages and tasks the human opened it on, oldest first (scripts/lib/chat/about.mjs). */
	about: { kind: 'message' | 'task'; title: string; messageId?: string; member?: string; todoId?: string; at: string }[];
	/** Cycles of this member that finished while the chat was open. */
	cycleCompletions: { at: string; exitCode: number }[];
}

/** What happened to a chat that is no longer open (`ChatSessions.gone`). */
interface ChatGoneInfo {
	id: string;
	reason: 'idle' | 'ended' | 'discarded' | 'unknown';
	[key: string]: unknown;
}

/**
 * The live-chat controller (`scripts/lib/chat/session.mjs`), injected by the
 * vite config the same way the adapters are. Sessions live in this process;
 * the agent it spawns writes to the member's files directly, and the
 * transcript is filed through the messaging adapter when a chat ends — see
 * teamos/docs/chat.md.
 */
interface ChatController {
	/** Resolves once chats saved by the previous dashboard process are restored. */
	ready(): Promise<void>;
	create(args: {
		/** Optional with `about`, which decides it. */
		member?: string;
		human: string;
		about?: { messageId?: string; member?: string; todoId?: string };
		continueFrom?: string;
		transcript?: ChatTranscriptEntry[];
	}): Promise<unknown>;
	summarize(session: unknown): ChatSessionInfo;
	get(id: string): unknown;
	turn(
		id: string,
		text: string,
		opts: { onEvent: (event: unknown) => void; signal: AbortSignal },
	): Promise<{ exitCode: number; answer: string }>;
	end(id: string, opts?: { persist?: boolean }): Promise<{ persisted: boolean; messageId?: string; wrappingUp?: boolean }>;
	status(
		member: string,
		opts?: { sessionId?: string },
	): Promise<{
		midCycle: boolean;
		since?: string;
		session: ChatSessionInfo | null;
		gone: ChatGoneInfo | null;
		changedFiles: string[];
	}>;
}

interface LogEntry {
	name: string;
	kind: 'cycle' | 'chat';
	priority: string | null;
	startedAt: string;
	updatedAt: string;
	size: number;
	running: boolean;
	status: 'running' | 'ok' | 'failed' | 'interrupted';
	exitCode: number | null;
	durationSec: number | null;
	costUsd: number | null;
	runs: number;
}

interface LogChunk {
	name: string;
	kind: 'cycle' | 'chat';
	size: number;
	from: number;
	to: number;
	text: string;
	running: boolean;
	exitCode: number | null;
	status: LogEntry['status'];
}

/**
 * Read-only view of a member's agent logs in `team/.logs/`
 * (`scripts/lib/logs.mjs`), injected by the vite config like the adapters.
 * It validates every member and log name itself and throws errors carrying
 * the HTTP status to answer with.
 */
interface LogReader {
	list(member: string): Promise<LogEntry[]>;
	read(member: string, name: string, opts: { tail?: number; from?: number; to?: number }): Promise<LogChunk>;
}

/** A note to a running agent, as the page shows it. See teamos/docs/running-notes.md. */
interface RunningNote {
	id: string;
	from: string;
	text: string;
	sentAt: string;
	wrapUp: boolean;
	status: 'waiting' | 'delivered' | 'undelivered';
	deliveredAt: string | null;
	during: string | null;
}

/** `scripts/lib/notes/store.mjs`. Its errors carry the HTTP status to answer with. */
interface NoteStore {
	memberNotes(
		teamDir: string,
		member: string,
	): Promise<{
		run: { id: string; priority: string; startedAt: string; endedAt: string | null; live: boolean } | null;
		notes: RunningNote[];
		missed: RunningNote[];
	}>;
	sendNote(
		teamDir: string,
		note: { member: string; from: string | null; text: unknown; runId?: string; wrapUp?: boolean },
	): Promise<RunningNote & { runId: string }>;
}

interface AuthConfig {
	/** If false, identity headers are ignored — the dashboard trusts its own localStorage selection. */
	trustProxy?: boolean;
	/** Lowercase header names checked in order; first match wins. */
	identityHeaders?: string[];
}

interface ApiOptions {
	teamDir: string;
	ticketsDir?: string;
	siblingDir?: string;
	siblingPort?: number;
	messagingAdapter: MessagingAdapter;
	messagingAdapterName: string;
	tasksAdapter: TasksAdapter;
	scheduleAdapter: ScheduleAdapter;
	scheduleAdapterName: string;
	auth?: AuthConfig;
	chat?: ChatController;
	logs?: LogReader;
	notes?: NoteStore;
	dashboards?: DashboardViews;
}

function json(res: ServerResponse, data: unknown, status = 200) {
	res.writeHead(status, { 'Content-Type': 'application/json' });
	res.end(JSON.stringify(data));
}

/**
 * Open a Server-Sent Events response and return its writer. One event shape
 * (a JSON object with a `kind`) on the default event type, so the client is a
 * few lines of split-on-blank-line rather than an EventSource — the turn that
 * carries the human's text has to be a POST.
 */
function sse(res: ServerResponse): (event: unknown) => void {
	res.writeHead(200, {
		'Content-Type': 'text/event-stream',
		'Cache-Control': 'no-cache',
		Connection: 'keep-alive',
		// Vite's dev server doesn't buffer, but a proxy in front of it might.
		'X-Accel-Buffering': 'no',
	});
	return (event: unknown) => {
		res.write(`data: ${JSON.stringify(event)}\n\n`);
	};
}

/**
 * Refuse writes a page on another site could forge from the browser of
 * someone who can reach the dashboard. The dashboard has no login, so any
 * page that knows its address can try to POST to it; a "simple" request
 * (form post, text/plain fetch) skips the CORS preflight and would land.
 * Every write the UI makes is a same-origin fetch, with a JSON body or none
 * (DELETE), so a write must: carry JSON when it carries a body, come from
 * this origin when the browser says where it came from (Origin, which
 * browsers send on every cross-origin write), and not be marked cross-site
 * by Sec-Fetch-Site. Tools without a browser (curl) send neither header and
 * still work. Returns the reason to refuse, or null.
 *
 * A read is refused only when its Origin is "null": that is a sandboxed frame,
 * such as a member's dashboard component, asking for the API itself.
 */
function crossSiteRefusal(req: IncomingMessage, method: string): string | null {
	const header = (name: string) => {
		const raw = req.headers[name];
		return (Array.isArray(raw) ? raw[0] : raw)?.trim();
	};
	if (method === 'GET' || method === 'HEAD') return header('origin') === 'null' ? 'Cross-site request refused' : null;

	const fetchSite = header('sec-fetch-site')?.toLowerCase();
	if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
		return 'Cross-site request refused';
	}

	const origin = header('origin');
	if (origin) {
		let originHost: string | null = null;
		try {
			const u = new URL(origin);
			if (u.protocol === 'http:' || u.protocol === 'https:') originHost = u.host.toLowerCase();
		} catch {
			/* "null" or garbage: refused below */
		}
		const host = header('host')?.toLowerCase();
		if (!originHost || !host || originHost !== host) return 'Cross-origin request refused';
	}

	const length = Number.parseInt(header('content-length') ?? '0', 10) || 0;
	const hasBody = length > 0 || header('transfer-encoding') !== undefined;
	const type = header('content-type')?.split(';')[0].trim().toLowerCase();
	if ((hasBody || type) && type !== 'application/json') {
		return 'Writes must be sent as application/json';
	}
	return null;
}

function readBody(req: IncomingMessage): Promise<string> {
	return new Promise((resolve, reject) => {
		let data = '';
		req.on('data', (chunk: Buffer) => (data += chunk));
		req.on('end', () => resolve(data));
		req.on('error', reject);
	});
}

function parseFrontmatter(content: string): { meta: Record<string, unknown>; body: string } {
	const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
	if (!match) return { meta: {}, body: content };
	const meta: Record<string, unknown> = {};
	for (const line of match[1].split('\n')) {
		const idx = line.indexOf(':');
		if (idx === -1) continue;
		const key = line.slice(0, idx).trim();
		let val: unknown = line.slice(idx + 1).trim();
		if (val === 'true') val = true;
		else if (val === 'false') val = false;
		else if (typeof val === 'string' && val.startsWith('[') && val.endsWith(']'))
			val = val
				.slice(1, -1)
				.split(',')
				.map((s) => s.trim().replace(/^["']|["']$/g, ''));
		meta[key] = val;
	}
	return { meta, body: match[2].trim() };
}

async function readJson(path: string, fallback: unknown = null): Promise<any> {
	try {
		return JSON.parse(await readFile(path, 'utf-8'));
	} catch {
		return fallback;
	}
}

async function readText(path: string, fallback = ''): Promise<string> {
	try {
		return await readFile(path, 'utf-8');
	} catch {
		return fallback;
	}
}

async function dirExists(path: string): Promise<boolean> {
	try {
		await access(path, constants.F_OK);
		return true;
	} catch {
		return false;
	}
}

async function countMdFiles(dir: string): Promise<number> {
	try {
		const files = await readdir(dir);
		return files.filter((f) => f.endsWith('.md')).length;
	} catch {
		return 0;
	}
}

function slugify(text: string): string {
	return text
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-|-$/g, '')
		.slice(0, 50);
}

function isValidMemberName(name: string): boolean {
	return /^[A-Za-z][A-Za-z0-9_-]{0,48}$/.test(name);
}

interface ProfileFields {
	title?: string;
	description?: string;
	type?: 'ai' | 'human' | 'system';
	active?: boolean;
	roles?: string[];
}

function serializeRoles(roles: string[]): string {
	const escaped = roles.map((r) => (r.includes(',') || r.includes(' ') ? `"${r.replace(/"/g, '\\"')}"` : r));
	return `[${escaped.join(', ')}]`;
}

function renderProfileMd(name: string, fields: ProfileFields, body: string): string {
	const roles = fields.roles ?? [];
	const fm = [
		'---',
		`name: ${name}`,
		`title: ${fields.title ?? ''}`,
		`description: ${fields.description ?? ''}`,
		`type: ${fields.type ?? 'ai'}`,
		`active: ${fields.active ?? true}`,
		`roles: ${serializeRoles(roles)}`,
		'---',
		'',
	].join('\n');
	return fm + (body ?? '') + (body && !body.endsWith('\n') ? '\n' : '');
}

function updateFrontmatterFields(content: string, patch: ProfileFields & { body?: string }): string {
	const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
	if (!match) return content;
	let fm = match[1];
	const body = patch.body !== undefined ? patch.body : match[2];

	const setField = (key: string, value: string) => {
		const re = new RegExp(`^(${key}):.*$`, 'm');
		if (re.test(fm)) {
			fm = fm.replace(re, `${key}: ${value}`);
		} else {
			fm = `${fm}\n${key}: ${value}`;
		}
	};

	if (patch.title !== undefined) setField('title', patch.title);
	if (patch.description !== undefined) setField('description', patch.description);
	if (patch.type !== undefined) setField('type', patch.type);
	if (patch.active !== undefined) setField('active', String(patch.active));
	if (patch.roles !== undefined) setField('roles', serializeRoles(patch.roles));

	const trimmedBody = body.replace(/^\s*\n/, '');
	return `---\n${fm}\n---\n\n${trimmedBody}${trimmedBody.endsWith('\n') ? '' : '\n'}`;
}

export function teamosApi(opts: ApiOptions): Plugin {
	const { teamDir, siblingDir, messagingAdapter, messagingAdapterName, tasksAdapter, scheduleAdapter, chat, logs, notes, dashboards } = opts;
	const siblingPort = opts.siblingPort ?? 3004;
	const ticketsDir = opts.ticketsDir ?? null;
	let ticketsAvailable: boolean | null = null;

	const auth = opts.auth ?? {};
	const trustProxy = auth.trustProxy === true;
	const identityHeaders = (auth.identityHeaders ?? []).map((h) => h.toLowerCase());

	async function resolveIdentity(
		req: IncomingMessage,
	): Promise<{ name: string | null; locked: boolean; source?: string; email?: string }> {
		if (!trustProxy || identityHeaders.length === 0) {
			return { name: null, locked: false };
		}
		for (const header of identityHeaders) {
			const raw = req.headers[header];
			const value = Array.isArray(raw) ? raw[0] : raw;
			if (!value) continue;
			const email = String(value).trim().toLowerCase();
			if (!email) continue;
			const manifest = await readJson(join(teamDir, 'members.json'), { members: [] });
			const members: any[] = manifest.members ?? [];
			const match = members.find((m: any) => typeof m.email === 'string' && m.email.toLowerCase() === email);
			return {
				name: match ? match.name : null,
				locked: true,
				source: header,
				email,
			};
		}
		return { name: null, locked: false };
	}

	async function hasTickets(): Promise<boolean> {
		if (ticketsAvailable !== null) return ticketsAvailable;
		ticketsAvailable = ticketsDir ? await dirExists(ticketsDir) : false;
		return ticketsAvailable;
	}

	async function getMemberSummaries() {
		const manifest = await readJson(join(teamDir, 'members.json'), { members: [] });
		return Promise.all(
			manifest.members.map(async (m: Record<string, unknown>) => {
				const inboxSummaries = await messagingAdapter.listInbox(m.name as string).catch(() => []);
				const items = await tasksAdapter.listTodos(m.name as string).catch(() => null);
				const events = await scheduleAdapter.listEvents(m.name as string).catch(() => []);
				return {
					...m,
					inboxCount: inboxSummaries.length,
					/** Null when the list can't be read. */
					todoCount: items?.length ?? null,
					blockedCount: items?.filter((t) => t.status === 'blocked').length ?? 0,
					eventCount: events.length,
				};
			}),
		);
	}

	async function getMemberDetail(name: string) {
		const dir = join(teamDir, 'members', name);
		const profileRaw = await readText(join(dir, 'profile.md'));
		const state = await readText(join(dir, 'state.md'));
		// One broken file shouldn't cost the rest of the page, but it mustn't look like an empty list.
		const todos = await listTodos(name).then(
			(items) => ({ items }),
			(err) => ({ items: [], error: err.message }),
		);
		const events = await scheduleAdapter.listEvents(name).catch(() => []);
		return {
			name,
			profile: parseFrontmatter(profileRaw),
			state,
			todos,
			schedule: { events },
		};
	}

	// ─── Thread grouping (a human view over the flat master store) ────────────
	//
	// The agent-facing contract is deliberately flat: a thread is the transitive
	// closure of `replyTo` pointers and a mailbox is a list of ids. That is right
	// for agents and unreadable for people — a working inbox is ninety rows of
	// "Re: ..." whose parents live in sent/ or archives/. These helpers build the
	// view the dashboard renders: chains resolved through the master store
	// (ancestors are pulled in for context even when they sit in none of this
	// member's mailboxes), then chains sharing a root subject folded into one
	// group, so one subject is one row no matter how many chains it spawned.

	const messageCache = new Map<string, { mtimeMs: number; msg: Message }>();

	/**
	 * Read a message through an mtime-validated cache. Grouping touches every id
	 * in every mailbox on each request; without this a member with a few hundred
	 * archived messages re-parses all of them on every page load.
	 */
	async function readCachedMessage(id: string): Promise<Message | null> {
		let mtimeMs: number | null = null;
		try {
			mtimeMs = (await stat(join(teamDir, 'messages', `${id}.md`))).mtimeMs;
		} catch {
			// Missing, or an adapter that isn't file-backed — fall through uncached.
		}
		if (mtimeMs !== null) {
			const hit = messageCache.get(id);
			if (hit && hit.mtimeMs === mtimeMs) return hit.msg;
		}
		const msg = await messagingAdapter.readMessage(id, { inlineParent: false }).catch(() => null);
		if (msg && mtimeMs !== null) messageCache.set(id, { mtimeMs, msg });
		return msg;
	}

	/** How many message files one request reads at once (see readCachedMessages). */
	const READ_BATCH = 64;

	/**
	 * readCachedMessage over many ids, in parallel batches: one file at a time,
	 * a ~1,900-message member took minutes on a cold disk. Missing ids are absent
	 * from the result.
	 */
	async function readCachedMessages(ids: string[]): Promise<Map<string, Message>> {
		const out = new Map<string, Message>();
		for (let i = 0; i < ids.length; i += READ_BATCH) {
			const batch = ids.slice(i, i + READ_BATCH);
			const msgs = await Promise.all(batch.map((id) => readCachedMessage(id)));
			msgs.forEach((m, j) => m && out.set(batch[j], m));
		}
		return out;
	}

	function normalizeSubject(subject: string): string {
		return (subject ?? '').replace(/^(\s*re:\s*)+/i, '').trim();
	}

	function previewOf(body: string): string {
		return (body ?? '')
			.replace(/```[\s\S]*?```/g, ' ')
			.replace(/[#>*_`]/g, '')
			.replace(/\s+/g, ' ')
			.trim()
			.slice(0, 240);
	}

	/** Cap on how far a replyTo walk follows before giving up on a malformed chain. */
	const MAX_CHAIN_DEPTH = 128;

	async function buildThreads(member: string): Promise<Thread[]> {
		// Mailbox membership comes from the adapter listings, not the raw json, so
		// the supersede-collapse rule applies here exactly as it does everywhere
		// else and the tab badge matches the dashboard's inbox count.
		const boxesById = new Map<string, MailBox[]>();
		const listers: Record<MailBox, () => Promise<MessageSummary[]>> = {
			inbox: () => messagingAdapter.listInbox(member),
			sent: () => messagingAdapter.listSent(member),
			archives: () => messagingAdapter.listArchives(member),
		};
		for (const box of ['inbox', 'sent', 'archives'] as MailBox[]) {
			const entries = await listers[box]().catch(() => []);
			for (const entry of entries) {
				const boxes = boxesById.get(entry.id);
				if (boxes) boxes.push(box);
				else boxesById.set(entry.id, [box]);
			}
		}

		// Every mailbox message, plus every ancestor reachable from one.
		// Read a generation at a time: the mailboxes first, then whichever parents
		// that wave named and no earlier wave loaded.
		const loaded = new Map<string, Message>();
		const tried = new Set<string>();
		let wave = [...boxesById.keys()];
		while (wave.length > 0) {
			for (const id of wave) tried.add(id);
			const got = await readCachedMessages(wave);
			for (const [id, msg] of got) loaded.set(id, msg);
			wave = [...new Set([...got.values()].map((m) => m.replyTo).filter((p): p is string => !!p && !tried.has(p)))];
		}

		// Root + depth per message. Memoized, and cycle-guarded: replyTo is written
		// by the adapter, but a hand-edited store shouldn't hang the server.
		const chain = new Map<string, { root: string; depth: number }>();
		function resolve(id: string): { root: string; depth: number } {
			const memo = chain.get(id);
			if (memo) return memo;
			const path: string[] = [];
			const seen = new Set<string>();
			let base: { root: string; depth: number } | null = null;
			let cur: string | undefined = id;
			while (cur && !seen.has(cur)) {
				const known = chain.get(cur);
				if (known) {
					base = known;
					break;
				}
				seen.add(cur);
				path.push(cur);
				const parent: string | undefined = loaded.get(cur)?.replyTo;
				cur = parent && loaded.has(parent) && path.length < MAX_CHAIN_DEPTH ? parent : undefined;
			}
			// path runs leaf → … → root (or → the first node with a known root).
			const root = base ? base.root : path[path.length - 1];
			const baseDepth = base ? base.depth + 1 : 0;
			for (let i = path.length - 1; i >= 0; i--) {
				chain.set(path[i], { root, depth: baseDepth + (path.length - 1 - i) });
			}
			return chain.get(id) as { root: string; depth: number };
		}

		// Fold chains into subject groups. An ancestor always resolves to the same
		// root as its descendants, so a group can never be context-only.
		const groups = new Map<string, string[]>();
		for (const id of loaded.keys()) {
			const rootMsg = loaded.get(resolve(id).root) ?? loaded.get(id);
			const subject = normalizeSubject(rootMsg?.subject ?? '');
			const key = subject ? subject.toLowerCase() : `id:${resolve(id).root}`;
			const ids = groups.get(key);
			if (ids) ids.push(id);
			else groups.set(key, [id]);
		}

		const threads: Thread[] = [];
		for (const ids of groups.values()) {
			const msgs = ids
				.map((id) => loaded.get(id) as Message)
				.sort((a, b) => (a.sentAt || '').localeCompare(b.sentAt || ''));
			const inMailbox = msgs.filter((m) => boxesById.has(m.id));
			const latest = inMailbox[inMailbox.length - 1] ?? msgs[msgs.length - 1];
			const participants: string[] = [];
			const projectCodes: string[] = [];
			for (const m of msgs) {
				for (const who of [m.from, ...(m.to ?? []), ...(m.cc ?? [])]) {
					if (who && !participants.includes(who)) participants.push(who);
				}
				if (m.projectCode && !projectCodes.includes(m.projectCode)) projectCodes.push(m.projectCode);
			}
			const boxCount = (box: MailBox) => msgs.filter((m) => boxesById.get(m.id)?.includes(box)).length;
			threads.push({
				id: msgs[0].id,
				subject: normalizeSubject(msgs[0].subject) || msgs[0].subject || '(no subject)',
				participants,
				projectCodes,
				messageCount: msgs.length,
				inboxCount: boxCount('inbox'),
				sentCount: boxCount('sent'),
				archiveCount: boxCount('archives'),
				firstAt: msgs[0].sentAt,
				lastAt: latest.sentAt,
				lastFrom: latest.from,
				preview: previewOf(latest.body),
				messages: msgs.map((m) => ({
					id: m.id,
					from: m.from,
					to: m.to ?? [],
					cc: m.cc?.length ? m.cc : undefined,
					subject: m.subject,
					sentAt: m.sentAt,
					replyTo: m.replyTo,
					projectCode: m.projectCode,
					supersedes: m.supersedes?.length ? m.supersedes : undefined,
					supersededBy: m.supersededBy,
					ask: m.ask,
					default: m.default,
					defaultBy: m.defaultBy,
					resolves: m.resolves,
					resolvedBy: m.resolvedBy,
					resolution: m.resolution,
					boxes: boxesById.get(m.id) ?? [],
					depth: resolve(m.id).depth,
				})),
			});
		}
		threads.sort((a, b) => (b.lastAt || '').localeCompare(a.lastAt || ''));
		return threads;
	}

	async function sendMessage(msg: {
		from: string;
		to: string[];
		cc?: string[];
		subject?: string;
		body: string;
		replyTo?: string;
		projectCode?: string;
		effort?: string;
		ask?: string;
		default?: string;
		defaultBy?: string;
		resolves?: string;
		urgent?: boolean;
	}) {
		return messagingAdapter.sendMessage(msg);
	}

	// ─── Todos ───────────────────────────────────────────────────────────────
	//
	// Every change goes through the tasks adapter, one item at a time: agents
	// write the same lists, so a whole list sent back by a browser would undo
	// whatever they did since it was loaded.

	/** A member's items, with whether the default of each has come due. */
	async function listTodos(name: string) {
		const now = Date.now();
		const items = await tasksAdapter.listTodos(name);
		return items.map((item) => ({ ...item, overdue: now > defaultDeadline(item.defaultBy) }));
	}

	/** The adapter would create a list for any name; the dashboard only offers the roster's. */
	async function requireMember(name: string) {
		const { members } = await readJson(join(teamDir, 'members.json'), { members: [] });
		if ((members ?? []).some((m: any) => m?.name === name)) return;
		throw Object.assign(new Error(`${name} is not in members.json`), { status: 404 });
	}

	/** Who is acting: the signed-in person where the proxy says, else who the browser picked. */
	async function actingAs(req: IncomingMessage, claimed: unknown): Promise<string | null> {
		const identity = await resolveIdentity(req);
		if (identity.locked) return identity.name;
		return typeof claimed === 'string' && claimed ? claimed : null;
	}

	/** Add to a list: an assigned task when someone else is adding it, else the owner's own todo. */
	async function addTodo(req: IncomingMessage, name: string, { from, ...input }: Record<string, unknown>) {
		const actor = await actingAs(req, from);
		if (actor && actor !== name) return tasksAdapter.assignTodo(actor, { ...input, member: name });
		return tasksAdapter.addTodo(name, input);
	}

	// ─── Attention: what a human member needs to see ─────────────────────────
	//
	// `ask: fyi` needs nothing from them: the adapter files it straight to their
	// archives and the digest lists recent ones. Questions are tasks on their
	// list; `needs` is only the `ask: decide` messages from before that, still in
	// their inbox, which no task was made from yet (migration 001 makes them).

	/** How far back the FYI digest reaches. */
	const FYI_DAYS = 14;

	/** When a defaultBy passes. A bare date runs to the end of that day, UTC (as the adapter rules). */
	function defaultDeadline(defaultBy?: string): number {
		if (!defaultBy) return Number.NaN;
		const v = defaultBy.trim();
		return Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(v) ? `${v}T23:59:59.999Z` : v);
	}

	async function getAttention(member: string) {
		const inbox = new Set((await messagingAdapter.listInbox(member).catch(() => [])).map((e) => e.id));
		const archives = (await messagingAdapter.listArchives(member).catch(() => [])).map((e) => e.id);
		const ids = new Set([...inbox, ...archives]);
		// Machine alerts from a system member (e.g. Monitor) are for the agents
		// on call, never for a human's attention, even if one is misaddressed.
		const manifest = await readJson(join(teamDir, 'members.json'), { members: [] });
		const system = new Set(
			(manifest.members ?? []).filter((m: any) => m?.type === 'system').map((m: any) => m.name),
		);
		const now = Date.now();
		const since = now - FYI_DAYS * 86_400_000;
		const tasked = new Set((await listTodos(member).catch(() => [])).map((t) => t.messageId).filter(Boolean));
		const needs: object[] = [];
		const fyi: object[] = [];
		for (const m of (await readCachedMessages([...ids])).values()) {
			if (m.from === member || m.supersededBy || system.has(m.from)) continue;
			if (!(m.to ?? []).includes(member) && !(m.cc ?? []).includes(member)) continue;
			if (m.ask === 'decide' && !m.resolvedBy) {
				// Archived is dealt with, even if nobody closed the question.
				if (tasked.has(m.id) || !inbox.has(m.id)) continue;
				needs.push({
					id: m.id,
					from: m.from,
					subject: m.subject,
					sentAt: m.sentAt,
					default: m.default ?? '',
					defaultBy: m.defaultBy ?? '',
					urgent: m.urgent === true,
					overdue: now > defaultDeadline(m.defaultBy),
				});
			} else if (m.ask === 'fyi' && Date.parse(m.sentAt) >= since) {
				fyi.push({ id: m.id, from: m.from, subject: m.subject, sentAt: m.sentAt, preview: previewOf(m.body) });
			}
		}
		// Soonest default first; then newest FYI first.
		const by = (x: any) => defaultDeadline(x.defaultBy) || 0;
		needs.sort((a: any, b: any) => by(a) - by(b));
		fyi.sort((a: any, b: any) => (b.sentAt || '').localeCompare(a.sentAt || ''));
		return { needs, fyi, fyiDays: FYI_DAYS };
	}

	async function getTicketSummary(): Promise<Record<string, number> | null> {
		if (!(await hasTickets()) || !ticketsDir) return null;
		const stages = ['fix', 'plan', 'implement', 'review', 'blocked', 'complete'];
		const counts: Record<string, number> = {};
		for (const stage of stages) {
			counts[stage] = await countMdFiles(join(ticketsDir, stage));
		}
		return counts;
	}

	async function getSibling(): Promise<{ name: string; url: string } | null> {
		if (!siblingDir || !(await dirExists(siblingDir))) return null;
		return { name: 'tess', url: `http://localhost:${siblingPort}` };
	}

	interface MemoInput {
		title: string;
		content: string;
		importance: string;
		authorName: string;
		projectCodes?: string[];
		expiresAt?: string;
	}

	/** The stored shape of a memo; optional fields are omitted rather than written empty. */
	function memoRecord(memo: MemoInput, postedAt: string) {
		return {
			title: memo.title,
			content: memo.content,
			postedAt,
			...(memo.expiresAt ? { expiresAt: memo.expiresAt } : {}),
			importance: memo.importance,
			authorName: memo.authorName,
			...(memo.projectCodes?.length ? { projectCodes: memo.projectCodes } : {}),
		};
	}

	async function createMemo(memo: MemoInput) {
		const memosPath = join(teamDir, 'memos.json');
		const data = await readJson(memosPath, { items: [] });
		const items: any[] = data.items ?? [];
		const newMemo = memoRecord(memo, new Date().toISOString());
		items.push(newMemo);
		data.items = items;
		await writeFile(memosPath, JSON.stringify(data, null, '\t'), 'utf-8');
		return newMemo;
	}

	/**
	 * Replace the editable fields of the memo at `index`, keeping its `postedAt`.
	 * Memos are addressed by position, so the caller also sends the `postedAt` it
	 * saw: if the clerk or an agent reordered or removed memos since the page
	 * loaded, the position no longer names the same memo and the edit is refused
	 * (null) rather than landing on a different one.
	 *
	 * A change to what the memo says (title, content, importance) stamps
	 * `revisedAt`, which re-surfaces it to members as REVISED in their next cycle
	 * (teamos/docs/memos.md); changing only its expiry or projects does not.
	 */
	async function updateMemo(index: number, memo: MemoInput & { postedAt: string }) {
		const memosPath = join(teamDir, 'memos.json');
		const data = await readJson(memosPath, { items: [] });
		const items: any[] = data.items ?? [];
		const current = items[index];
		if (current?.postedAt !== memo.postedAt) return null;
		const reworded =
			current.title !== memo.title || current.content !== memo.content || current.importance !== memo.importance;
		const updated = {
			...current,
			...memoRecord(memo, memo.postedAt),
			...(reworded ? { revisedAt: new Date().toISOString() } : {}),
		};
		if (!memo.expiresAt) delete updated.expiresAt;
		if (!memo.projectCodes?.length) delete updated.projectCodes;
		items[index] = updated;
		data.items = items;
		await writeFile(memosPath, JSON.stringify(data, null, '\t'), 'utf-8');
		return updated;
	}

	async function archiveMemo(index: number) {
		const memosPath = join(teamDir, 'memos.json');
		const data = await readJson(memosPath, { items: [] });
		const items: any[] = data.items ?? [];
		if (index < 0 || index >= items.length) throw new Error('Invalid memo index');
		const [memo] = items.splice(index, 1);
		await writeFile(memosPath, JSON.stringify(data, null, '\t'), 'utf-8');
		const archivesDir = join(teamDir, 'archives');
		await mkdir(archivesDir, { recursive: true });
		const slug = memo.title ? slugify(memo.title) : Date.now().toString();
		let filename = `memo-${slug}.json`;
		try {
			await access(join(archivesDir, filename), constants.F_OK);
			filename = `memo-${slug}-${Date.now().toString(36)}.json`;
		} catch {
			/* no collision */
		}
		await writeFile(join(archivesDir, filename), JSON.stringify(memo, null, '\t'), 'utf-8');
		return { archivedAs: filename };
	}

	async function createMember(input: {
		name: string;
		title?: string;
		description?: string;
		type?: 'ai' | 'human' | 'system';
		active?: boolean;
		roles?: string[];
		body?: string;
		email?: string;
	}) {
		const name = (input.name ?? '').trim();
		if (!isValidMemberName(name)) {
			throw new Error('Invalid member name (letters, digits, _ or - only; must start with a letter)');
		}

		const manifestPath = join(teamDir, 'members.json');
		const manifest = await readJson(manifestPath, { members: [] });
		const members: any[] = manifest.members ?? [];
		if (members.some((m: any) => m.name === name)) {
			throw new Error(`Member "${name}" already exists`);
		}

		const fields: ProfileFields = {
			title: input.title ?? '',
			description: input.description ?? '',
			type: input.type ?? 'ai',
			active: input.active ?? true,
			roles: input.roles ?? [],
		};

		const memberDir = join(teamDir, 'members', name);
		await mkdir(memberDir, { recursive: true });
		await mkdir(join(memberDir, 'inbox'), { recursive: true });
		await mkdir(join(memberDir, 'archives'), { recursive: true });

		const defaultBody = input.body?.trim() || `# ${name}\n\n${fields.description || ''}\n`;
		await writeFile(join(memberDir, 'profile.md'), renderProfileMd(name, fields, defaultBody), 'utf-8');
		await writeFile(join(memberDir, 'state.md'), '', 'utf-8');
		await writeFile(join(memberDir, 'todo.json'), JSON.stringify({ items: [] }, null, '\t'), 'utf-8');
		await writeFile(join(memberDir, 'schedule.json'), JSON.stringify({ events: [] }, null, '\t'), 'utf-8');
		await writeFile(join(memberDir, 'inbox.json'), JSON.stringify({ items: [] }, null, '\t'), 'utf-8');
		await writeFile(join(memberDir, 'sent.json'), JSON.stringify({ items: [] }, null, '\t'), 'utf-8');
		await writeFile(join(memberDir, 'archives.json'), JSON.stringify({ items: [] }, null, '\t'), 'utf-8');

		const entry: Record<string, unknown> = {
			name,
			title: fields.title ?? '',
			roles: fields.roles ?? [],
			active: fields.active ?? true,
			type: fields.type ?? 'ai',
		};
		if (input.email) entry.email = input.email.trim().toLowerCase();
		members.push(entry);
		manifest.members = members;
		await writeFile(manifestPath, `${JSON.stringify(manifest, null, '\t')}\n`, 'utf-8');
		return entry;
	}

	async function updateMemberProfile(name: string, patch: ProfileFields & { body?: string; email?: string | null }) {
		const memberDir = join(teamDir, 'members', name);
		const profilePath = join(memberDir, 'profile.md');
		const existing = await readText(profilePath);
		if (!existing) throw new Error(`Member "${name}" not found`);
		const updated = updateFrontmatterFields(existing, patch);
		await writeFile(profilePath, updated, 'utf-8');

		const manifestPath = join(teamDir, 'members.json');
		const manifest = await readJson(manifestPath, { members: [] });
		const members: any[] = manifest.members ?? [];
		const idx = members.findIndex((m: any) => m.name === name);
		if (idx !== -1) {
			const entry = { ...members[idx] };
			if (patch.title !== undefined) entry.title = patch.title;
			if (patch.type !== undefined) entry.type = patch.type;
			if (patch.active !== undefined) entry.active = patch.active;
			if (patch.roles !== undefined) entry.roles = patch.roles;
			if (patch.email !== undefined) {
				if (patch.email === null || patch.email === '') entry.email = undefined;
				else entry.email = String(patch.email).trim().toLowerCase();
			}
			members[idx] = entry;
			manifest.members = members;
			await writeFile(manifestPath, `${JSON.stringify(manifest, null, '\t')}\n`, 'utf-8');
		}
		return { ok: true };
	}

	async function deleteMember(name: string) {
		const manifestPath = join(teamDir, 'members.json');
		const manifest = await readJson(manifestPath, { members: [] });
		const members: any[] = manifest.members ?? [];
		const idx = members.findIndex((m: any) => m.name === name);
		if (idx === -1) throw new Error(`Member "${name}" not found`);
		members.splice(idx, 1);
		manifest.members = members;
		await writeFile(manifestPath, `${JSON.stringify(manifest, null, '\t')}\n`, 'utf-8');

		const memberDir = join(teamDir, 'members', name);
		await rm(memberDir, { recursive: true, force: true });
		return { ok: true };
	}

	async function stopCycle(): Promise<{ ok: boolean }> {
		const stopFile = join(teamDir, '.stop');
		await writeFile(stopFile, '', 'utf-8');
		return { ok: true };
	}

	async function isStopPending(): Promise<boolean> {
		return dirExists(join(teamDir, '.stop'));
	}

	async function pauseCycle(): Promise<{ ok: boolean }> {
		await writeFile(join(teamDir, '.pause'), '', 'utf-8');
		return { ok: true };
	}

	async function resumeCycle(): Promise<{ ok: boolean }> {
		await unlink(join(teamDir, '.pause')).catch(() => {});
		return { ok: true };
	}

	async function isPaused(): Promise<boolean> {
		return dirExists(join(teamDir, '.pause'));
	}

	return {
		name: 'teamos-api',
		configureServer(server) {
			server.middlewares.use(async (req, res, next) => {
				if (!req.url?.startsWith('/api/')) return next();

				const url = new URL(req.url, `http://${req.headers.host}`);
				const path = url.pathname;
				const method = req.method?.toUpperCase() ?? 'GET';

				const refusal = crossSiteRefusal(req, method);
				if (refusal) return json(res, { error: refusal }, 403);

				try {
					if (dashboards && path.startsWith('/api/dashboards')) {
						const answer = await dashboardRoute(dashboards, method, path);
						return json(res, answer.body, answer.status);
					}

					if (path === '/api/messaging/info' && method === 'GET') {
						return json(res, { adapter: messagingAdapterName });
					}

					if (path === '/api/me' && method === 'GET') {
						return json(res, await resolveIdentity(req));
					}

					if (path === '/api/members' && method === 'GET') {
						return json(res, await getMemberSummaries());
					}

					if (path === '/api/members' && method === 'POST') {
						const body = JSON.parse(await readBody(req));
						return json(res, await createMember(body), 201);
					}

					if (path === '/api/memos' && method === 'GET') {
						return json(res, await readJson(join(teamDir, 'memos.json'), { items: [] }));
					}

					if (path === '/api/memos' && method === 'POST') {
						const memo = JSON.parse(await readBody(req));
						return json(res, await createMemo(memo), 201);
					}

					const memoMatch = path.match(/^\/api\/memos\/(\d+)$/);
					if (memoMatch && method === 'PUT') {
						const body = JSON.parse(await readBody(req));
						const updated = await updateMemo(Number.parseInt(memoMatch[1], 10), body);
						if (!updated) return json(res, { error: 'Memos changed since this page loaded — reload and edit again' }, 409);
						return json(res, updated);
					}

					if (path.match(/^\/api\/memos\/(\d+)\/archive$/) && method === 'POST') {
						const idx = Number.parseInt(path.match(/^\/api\/memos\/(\d+)\/archive$/)![1], 10);
						return json(res, await archiveMemo(idx));
					}

					if (path === '/api/projects' && method === 'GET') {
						return json(res, await readJson(join(teamDir, 'projects.json'), { projects: [] }));
					}

					if (path === '/api/projects' && method === 'POST') {
						const input = JSON.parse(await readBody(req));
						const projectsPath = join(teamDir, 'projects.json');
						const data = await readJson(projectsPath, { projects: [] });
						const projects: any[] = data.projects ?? [];
						const code = String(input.code ?? '').trim();
						if (!code) throw new Error('Project code is required');
						if (projects.some((p: any) => p.code === code)) {
							throw new Error(`Project "${code}" already exists`);
						}
						const entry = {
							code,
							name: String(input.name ?? '').trim(),
							description: String(input.description ?? '').trim(),
							status: String(input.status ?? 'active').trim(),
						};
						projects.push(entry);
						data.projects = projects;
						await writeFile(projectsPath, `${JSON.stringify(data, null, '\t')}\n`, 'utf-8');
						return json(res, entry, 201);
					}

					const projectMatch = path.match(/^\/api\/projects\/([^/]+)$/);
					if (projectMatch && (method === 'PATCH' || method === 'DELETE')) {
						const code = decodeURIComponent(projectMatch[1]);
						const projectsPath = join(teamDir, 'projects.json');
						const data = await readJson(projectsPath, { projects: [] });
						const projects: any[] = data.projects ?? [];
						const idx = projects.findIndex((p: any) => p.code === code);
						if (idx === -1) return json(res, { error: 'Project not found' }, 404);
						if (method === 'DELETE') {
							projects.splice(idx, 1);
						} else {
							const patchBody = JSON.parse(await readBody(req));
							const entry = { ...projects[idx] };
							if (patchBody.name !== undefined) entry.name = String(patchBody.name).trim();
							if (patchBody.description !== undefined) entry.description = String(patchBody.description).trim();
							if (patchBody.status !== undefined) entry.status = String(patchBody.status).trim();
							projects[idx] = entry;
						}
						data.projects = projects;
						await writeFile(projectsPath, `${JSON.stringify(data, null, '\t')}\n`, 'utf-8');
						return json(res, { ok: true });
					}

					if (path === '/api/org' && method === 'GET') {
						const content = await readText(join(teamDir, 'org.md'));
						return json(res, { content });
					}

					if (path === '/api/org' && method === 'PUT') {
						const { content } = JSON.parse(await readBody(req));
						await writeFile(join(teamDir, 'org.md'), content ?? '', 'utf-8');
						return json(res, { ok: true });
					}

					if (path === '/api/tickets' && method === 'GET') {
						return json(res, await getTicketSummary());
					}

					if (path === '/api/sibling' && method === 'GET') {
						return json(res, await getSibling());
					}

					if (path === '/api/cycle/stop' && method === 'POST') {
						return json(res, await stopCycle());
					}

					if (path === '/api/cycle/pause' && method === 'POST') {
						return json(res, await pauseCycle());
					}

					if (path === '/api/cycle/resume' && method === 'POST') {
						return json(res, await resumeCycle());
					}

					if (path === '/api/cycle/status' && method === 'GET') {
						return json(res, {
							stopPending: await isStopPending(),
							paused: await isPaused(),
						});
					}

					// ─── Chat (live conversation with a member) ──────────────
					//
					// Spawns an agent per turn and streams it back. The spawn
					// has the same tools a cycle does, so a chat can act on
					// what it decides — see teamos/docs/chat.md for why that no
					// longer needs a lock. These routes make the dashboard a
					// process-spawning surface, so they inherit the deployment
					// rule the dashboard already relies on: the port is
					// reachable only through the tailnet or the auth proxy in
					// front of it.
					if (path.startsWith('/api/chat/')) {
						if (!chat) return json(res, { error: 'Chat is not configured on this dashboard.' }, 501);
						// Chats the previous process saved come back before any route sees them.
						await chat.ready();

						if (path === '/api/chat/status' && method === 'GET') {
							const member = url.searchParams.get('member') ?? '';
							if (!member) return json(res, { error: 'member is required' }, 400);
							// `session` is the chat the polling tab has open: the poll is its
							// heartbeat, and the answer says what happened to it if it has gone.
							const sessionId = url.searchParams.get('session') || undefined;
							return json(res, await chat.status(member, { sessionId }));
						}

						if (path === '/api/chat/sessions' && method === 'POST') {
							const { member, human, continueFrom, transcript, about } = JSON.parse(await readBody(req));
							const session = await chat.create({ member, human, continueFrom, transcript, about });
							return json(res, chat.summarize(session), 201);
						}

						let chatMatch = path.match(/^\/api\/chat\/sessions\/([^/]+)\/turn$/);
						if (chatMatch && method === 'POST') {
							const id = decodeURIComponent(chatMatch[1]);
							const { text } = JSON.parse(await readBody(req));
							chat.get(id); // 404 before the stream opens, not as an event inside it
							const controller = new AbortController();
							// The client going away is the common case (tab closed,
							// navigated off mid-answer). Abort tree-kills the agent
							// rather than leaving it to bill out the idle timeout.
							// It is the *response* socket closing that reports this —
							// an aborted request does not always emit 'close' on req.
							// Firing again after a normal end is a no-op.
							const clientGone = () => controller.abort();
							req.on('close', clientGone);
							res.on('close', clientGone);
							const send = sse(res);
							try {
								const { exitCode, answer } = await chat.turn(id, text, {
									onEvent: (event) => send(event),
									signal: controller.signal,
								});
								send({ kind: 'done', exitCode, answer });
							} catch (err: any) {
								send({ kind: 'error', message: err.message, gone: err.gone });
							}
							return res.end();
						}

						chatMatch = path.match(/^\/api\/chat\/sessions\/([^/]+)$/);
						if (chatMatch && method === 'GET') {
							return json(res, chat.summarize(chat.get(decodeURIComponent(chatMatch[1]))));
						}
						if (chatMatch && method === 'DELETE') {
							const id = decodeURIComponent(chatMatch[1]);
							const persist = url.searchParams.get('persist') !== '0';
							return json(res, await chat.end(id, { persist }));
						}

						return json(res, { error: 'Not found' }, 404);
					}

					// ─── Messages (id-scoped master store) ───────────────────
					if (path === '/api/messages' && method === 'POST') {
						const msg = JSON.parse(await readBody(req));
						return json(res, await sendMessage(msg), 201);
					}

					// Bodies for a whole thread in one round trip — the dashboard opens
					// threads, not single messages.
					if (path === '/api/messages/batch' && method === 'POST') {
						const { ids } = JSON.parse(await readBody(req));
						const wanted: string[] = Array.isArray(ids) ? ids.slice(0, 500).map(String) : [];
						const out: Message[] = [];
						for (const id of wanted) {
							const msg = await readCachedMessage(id);
							if (msg) out.push(msg);
						}
						return json(res, out);
					}

					let match = path.match(/^\/api\/messages\/([^/]+)$/);
					if (match && method === 'GET') {
						const id = decodeURIComponent(match[1]);
						try {
							const msg = await messagingAdapter.readMessage(id, { inlineParent: true });
							return json(res, msg);
						} catch {
							return json(res, { error: 'Not found' }, 404);
						}
					}

					// ─── Member detail & mailboxes ───────────────────────────
					match = path.match(/^\/api\/members\/([^/]+)$/);
					if (match && method === 'GET') {
						return json(res, await getMemberDetail(decodeURIComponent(match[1])));
					}
					if (match && method === 'DELETE') {
						return json(res, await deleteMember(decodeURIComponent(match[1])));
					}

					match = path.match(/^\/api\/members\/([^/]+)\/profile$/);
					if (match && method === 'PATCH') {
						const name = decodeURIComponent(match[1]);
						const body = JSON.parse(await readBody(req));
						return json(res, await updateMemberProfile(name, body));
					}

					match = path.match(/^\/api\/members\/([^/]+)\/attention$/);
					if (match && method === 'GET') {
						return json(res, await getAttention(decodeURIComponent(match[1])));
					}

					match = path.match(/^\/api\/members\/([^/]+)\/threads$/);
					if (match && method === 'GET') {
						return json(res, await buildThreads(decodeURIComponent(match[1])));
					}

					// ─── Agent logs (read-only) ──────────────────────────────
					//
					// The reader checks both names against strict patterns and
					// confirms the resolved path is a plain file inside .logs/ —
					// see scripts/lib/logs.mjs.
					match = path.match(/^\/api\/members\/([^/]+)\/logs$/);
					if (match && method === 'GET') {
						if (!logs) return json(res, { error: 'Logs are not configured on this dashboard.' }, 501);
						return json(res, await logs.list(decodeURIComponent(match[1])));
					}

					match = path.match(/^\/api\/members\/([^/]+)\/logs\/([^/]+)$/);
					if (match && method === 'GET') {
						if (!logs) return json(res, { error: 'Logs are not configured on this dashboard.' }, 501);
						const num = (key: string) => {
							const raw = url.searchParams.get(key);
							return raw === null || raw === '' ? undefined : Number(raw);
						};
						return json(
							res,
							await logs.read(decodeURIComponent(match[1]), decodeURIComponent(match[2]), {
								tail: num('tail'),
								from: num('from'),
								to: num('to'),
							}),
						);
					}

					// ─── Notes to a running agent ────────────────────────────
					match = path.match(/^\/api\/members\/([^/]+)\/notes$/);
					if (match && (method === 'GET' || method === 'POST')) {
						if (!notes) return json(res, { error: 'Notes are not configured on this dashboard.' }, 501);
						const member = decodeURIComponent(match[1]);
						await requireMember(member);
						if (method === 'GET') return json(res, await notes.memberNotes(teamDir, member));
						const { from, text, runId, wrapUp } = JSON.parse(await readBody(req));
						// The page says which cycle it was showing; without it a note could reach the next one.
						if (typeof runId !== 'string' || !runId) return json(res, { error: 'runId is required' }, 400);
						const sender = await actingAs(req, from);
						return json(res, await notes.sendNote(teamDir, { member, from: sender, text, runId, wrapUp: wrapUp === true }));
					}

					match = path.match(/^\/api\/members\/([^/]+)\/inbox$/);
					if (match && method === 'GET') {
						return json(res, await messagingAdapter.listInbox(decodeURIComponent(match[1])));
					}

					match = path.match(/^\/api\/members\/([^/]+)\/sent$/);
					if (match && method === 'GET') {
						return json(res, await messagingAdapter.listSent(decodeURIComponent(match[1])));
					}

					match = path.match(/^\/api\/members\/([^/]+)\/archives$/);
					if (match && method === 'GET') {
						return json(res, await messagingAdapter.listArchives(decodeURIComponent(match[1])));
					}

					match = path.match(/^\/api\/members\/([^/]+)\/inbox\/([^/]+)\/archive$/);
					if (match && method === 'POST') {
						const name = decodeURIComponent(match[1]);
						const id = decodeURIComponent(match[2]);
						await messagingAdapter.archiveMessage(name, id);
						return json(res, { ok: true });
					}

					match = path.match(/^\/api\/members\/([^/]+)\/archives\/([^/]+)\/unarchive$/);
					if (match && method === 'POST') {
						const name = decodeURIComponent(match[1]);
						const id = decodeURIComponent(match[2]);
						await messagingAdapter.unarchiveMessage(name, id);
						return json(res, { ok: true });
					}

					match = path.match(/^\/api\/members\/([^/]+)\/inbox\/([^/]+)$/);
					if (match && method === 'DELETE') {
						const name = decodeURIComponent(match[1]);
						const id = decodeURIComponent(match[2]);
						await messagingAdapter.deleteInboxMessage(name, id);
						return json(res, { ok: true });
					}

					match = path.match(/^\/api\/members\/([^/]+)\/archives\/([^/]+)$/);
					if (match && method === 'DELETE') {
						const name = decodeURIComponent(match[1]);
						const id = decodeURIComponent(match[2]);
						await messagingAdapter.deleteArchivedMessage(name, id);
						return json(res, { ok: true });
					}

					match = path.match(/^\/api\/members\/([^/]+)\/todos$/);
					if (match) {
						const name = decodeURIComponent(match[1]);
						await requireMember(name);
						if (method === 'GET') return json(res, { items: await listTodos(name) });
						if (method === 'POST') {
							return json(res, await addTodo(req, name, JSON.parse(await readBody(req))), 201);
						}
					}

					match = path.match(/^\/api\/members\/([^/]+)\/todos\/([^/]+)(?:\/(complete|close))?$/);
					if (match) {
						const name = decodeURIComponent(match[1]);
						const id = decodeURIComponent(match[2]);
						const action = match[3];
						await requireMember(name);
						if (!action && method === 'PATCH') {
							await tasksAdapter.updateTodo(name, id, JSON.parse(await readBody(req)));
							return json(res, { ok: true });
						}
						if (!action && method === 'DELETE') {
							await tasksAdapter.removeTodo(name, id);
							return json(res, { ok: true });
						}
						if (action === 'complete' && method === 'POST') {
							const { answer, by } = JSON.parse((await readBody(req)) || '{}');
							// The adapter refuses an answer given for someone else.
							return json(res, await tasksAdapter.completeTodo(name, id, { answer, by: (await actingAs(req, by)) ?? name }));
						}
						// The asker takes back what they assigned; the adapter checks it was them.
						if (action === 'close' && method === 'POST') {
							const { from, outcome, note } = JSON.parse(await readBody(req));
							const asker = (await actingAs(req, from)) ?? '';
							return json(res, await tasksAdapter.closeAssignedTodo(asker, { member: name, id, outcome, note }));
						}
					}

					match = path.match(/^\/api\/members\/([^/]+)\/state$/);
					if (match && method === 'PUT') {
						const name = decodeURIComponent(match[1]);
						const { state } = JSON.parse(await readBody(req));
						await writeFile(join(teamDir, 'members', name, 'state.md'), state, 'utf-8');
						return json(res, { ok: true });
					}

					match = path.match(/^\/api\/members\/([^/]+)\/schedule$/);
					if (match) {
						const name = decodeURIComponent(match[1]);
						if (method === 'GET') {
							const events = await scheduleAdapter.listEvents(name);
							return json(res, { events });
						}
						if (method === 'POST') {
							const input = JSON.parse(await readBody(req));
							const { id } = await scheduleAdapter.addEvent(name, input);
							return json(res, { id }, 201);
						}
					}

					match = path.match(/^\/api\/members\/([^/]+)\/schedule\/([^/]+)$/);
					if (match) {
						const name = decodeURIComponent(match[1]);
						const id = decodeURIComponent(match[2]);
						if (method === 'PATCH') {
							const patch = JSON.parse(await readBody(req));
							await scheduleAdapter.updateEvent(name, id, patch);
							return json(res, { ok: true });
						}
						if (method === 'DELETE') {
							await scheduleAdapter.removeEvent(name, id);
							return json(res, { ok: true });
						}
					}

					json(res, { error: 'Not found' }, 404);
				} catch (err: any) {
					// A 4xx is the client's mistake (a bad log name probing for
					// a way out of .logs/, say) — one line, not a stack.
					if (err.status && err.status < 500) console.warn('[teamos-api]', method, path, err.status, err.message);
					else console.error('[teamos-api]', err);
					// Chat, log and task errors carry the status they mean (404 unknown
					// member, log or task, 409 a chat already open, 400 a bad log name, 410
					// a chat that has ended); everything else is a 500. A chat that
					// has gone says what happened to it, so the pane can offer to
					// continue it.
					if (res.headersSent) res.end();
					else json(res, { error: err.message, ...(err.gone ? { gone: err.gone } : {}) }, err.status ?? 500);
				}
			});
		},
	};
}
