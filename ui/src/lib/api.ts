import type {
	AboutRef,
	Ask,
	Attention,
	ChatEvent,
	ChatGone,
	ChatSession,
	ChatTranscriptEntry,
	ChatStatus,
	Effort,
	MemberDetail,
	MemberSummary,
	Memo,
	Message,
	MessageSummary,
	MessagingInfo,
	NewTodo,
	Priority,
	Project,
	SiblingInfo,
	Thread,
	TicketCounts,
	TodoItem,
} from './types.js';
import type { ComponentSource, DashboardView, OverviewRow } from './dashboards.js';
import type { LogChunk, LogEntry } from './logs.js';
import type { MemberNotes, RunningNote } from './notes.js';

type MemoInput = Omit<Memo, 'postedAt'>;

/** A failed request, with its status and, for a chat that has ended, what happened to it. */
export class ApiError extends Error {
	status: number;
	gone?: ChatGone;
	constructor(message: string, status: number, gone?: ChatGone) {
		super(message);
		this.status = status;
		this.gone = gone;
	}
}

async function failure(res: Response): Promise<ApiError> {
	let detail = '';
	let gone: ChatGone | undefined;
	try {
		const data = await res.json();
		if (data && typeof data.error === 'string') detail = data.error;
		if (data?.gone) gone = data.gone;
	} catch {
		try {
			detail = (await res.text()).trim();
		} catch {
			/* ignore */
		}
	}
	return new ApiError(detail || `${res.status} ${res.statusText}`, res.status, gone);
}

async function get<T>(url: string): Promise<T> {
	const res = await fetch(url);
	if (!res.ok) throw await failure(res);
	return res.json();
}

async function post<T>(url: string, body: unknown): Promise<T> {
	const res = await fetch(url, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body),
	});
	if (!res.ok) throw await failure(res);
	return res.json();
}

async function put(url: string, body: unknown): Promise<void> {
	const res = await fetch(url, {
		method: 'PUT',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body),
	});
	if (!res.ok) throw await failure(res);
}

async function putJson<T>(url: string, body: unknown): Promise<T> {
	const res = await fetch(url, {
		method: 'PUT',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body),
	});
	if (!res.ok) throw await failure(res);
	return res.json();
}

async function del(url: string): Promise<void> {
	const res = await fetch(url, { method: 'DELETE' });
	if (!res.ok) throw await failure(res);
}

/** DELETE that returns a body — ending a chat reports what it filed. */
async function delJson<T>(url: string): Promise<T> {
	const res = await fetch(url, { method: 'DELETE' });
	if (!res.ok) throw await failure(res);
	return res.json();
}

async function patch(url: string, body: unknown): Promise<void> {
	const res = await fetch(url, {
		method: 'PATCH',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body),
	});
	if (!res.ok) throw await failure(res);
}

export interface CreateMemberArgs {
	name: string;
	title?: string;
	description?: string;
	type?: 'ai' | 'human';
	active?: boolean;
	roles?: string[];
	body?: string;
	email?: string;
}

export interface UpdateMemberProfileArgs {
	title?: string;
	description?: string;
	type?: 'ai' | 'human';
	active?: boolean;
	roles?: string[];
	body?: string;
	email?: string | null;
}

export interface MeInfo {
	/** Resolved member name, or null if no header matched and client should use its local selection. */
	name: string | null;
	/** True when the server resolved identity from a trusted proxy header. Clients should treat this as read-only. */
	locked: boolean;
	/** Source header name that matched (only set when locked). */
	source?: string;
	/** Email that was looked up (only set when locked). */
	email?: string;
}

export interface SendMessageArgs {
	from: string;
	to: string[];
	cc?: string[];
	subject?: string;
	body: string;
	replyTo?: string;
	projectCode?: string;
	/** Human senders only; the server refuses it from an agent. */
	effort?: Effort;
	ask?: Ask;
}

/**
 * Send one chat turn and yield the member's stream as it arrives.
 *
 * The turn carries the human's text, so it has to be a POST — which rules out
 * EventSource and leaves a hand-rolled read of the SSE frames. Aborting the
 * signal drops the request, which the server takes as "kill the agent".
 */
async function* chatTurn(id: string, text: string, signal?: AbortSignal): AsyncGenerator<ChatEvent> {
	const res = await fetch(`/api/chat/sessions/${encodeURIComponent(id)}/turn`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ text }),
		signal,
	});
	if (!res.ok || !res.body) throw await failure(res);
	const reader = res.body.getReader();
	const decoder = new TextDecoder();
	let buf = '';
	while (true) {
		const { value, done } = await reader.read();
		if (done) break;
		buf += decoder.decode(value, { stream: true });
		const frames = buf.split('\n\n');
		buf = frames.pop() ?? '';
		for (const frame of frames) {
			const line = frame.split('\n').find((l) => l.startsWith('data:'));
			if (!line) continue;
			yield JSON.parse(line.slice(5).trim()) as ChatEvent;
		}
	}
}

export const api = {
	members: () => get<MemberSummary[]>('/api/members'),
	member: (name: string) => get<MemberDetail>(`/api/members/${encodeURIComponent(name)}`),
	createMember: (args: CreateMemberArgs) =>
		post<{ name: string; title: string; roles: string[]; active: boolean; type: string }>('/api/members', args),
	updateMemberProfile: (name: string, patchBody: UpdateMemberProfileArgs) =>
		patch(`/api/members/${encodeURIComponent(name)}/profile`, patchBody),
	deleteMember: (name: string) => del(`/api/members/${encodeURIComponent(name)}`),
	inbox: (name: string) => get<MessageSummary[]>(`/api/members/${encodeURIComponent(name)}/inbox`),
	sent: (name: string) => get<MessageSummary[]>(`/api/members/${encodeURIComponent(name)}/sent`),
	archives: (name: string) => get<MessageSummary[]>(`/api/members/${encodeURIComponent(name)}/archives`),
	message: (id: string) => get<Message>(`/api/messages/${encodeURIComponent(id)}`),
	/** Subject-grouped, reply-chain-resolved view of a member's mailboxes. */
	threads: (name: string) => get<Thread[]>(`/api/members/${encodeURIComponent(name)}/threads`),
	/** A member's recent FYI digest, and any old questions that are not on their task list. */
	attention: (name: string) => get<Attention>(`/api/members/${encodeURIComponent(name)}/attention`),
	/** Bodies for a whole thread in one request. */
	messagesBatch: (ids: string[]) => post<Message[]>('/api/messages/batch', { ids }),
	sendMessage: (msg: SendMessageArgs) => post<{ id: string; sentAt: string }>('/api/messages', msg),
	archiveMessage: (member: string, id: string) =>
		post<{ ok: boolean }>(`/api/members/${encodeURIComponent(member)}/inbox/${encodeURIComponent(id)}/archive`, {}),
	unarchiveMessage: (member: string, id: string) =>
		post<{ ok: boolean }>(
			`/api/members/${encodeURIComponent(member)}/archives/${encodeURIComponent(id)}/unarchive`,
			{},
		),
	deleteMessage: (member: string, id: string) =>
		del(`/api/members/${encodeURIComponent(member)}/inbox/${encodeURIComponent(id)}`),
	deleteArchive: (member: string, id: string) =>
		del(`/api/members/${encodeURIComponent(member)}/archives/${encodeURIComponent(id)}`),
	todos: (name: string) => get<{ items: TodoItem[] }>(`/api/members/${encodeURIComponent(name)}/todos`),
	addTodo: (name: string, todo: NewTodo) =>
		post<{ id: string }>(`/api/members/${encodeURIComponent(name)}/todos`, todo),
	updateTodo: (name: string, id: string, patchBody: { priority?: Priority }) =>
		patch(`/api/members/${encodeURIComponent(name)}/todos/${encodeURIComponent(id)}`, patchBody),
	removeTodo: (name: string, id: string) =>
		del(`/api/members/${encodeURIComponent(name)}/todos/${encodeURIComponent(id)}`),
	/** Done. An item someone assigned needs the answer, which goes to them. */
	completeTodo: (name: string, id: string, by?: string, answer?: string) =>
		post<{ messageId?: string }>(
			`/api/members/${encodeURIComponent(name)}/todos/${encodeURIComponent(id)}/complete`,
			{ by, answer },
		),
	/** Take back a task `from` put on this member's list. */
	withdrawTodo: (name: string, id: string, from: string, note?: string) =>
		post<{ messageId?: string }>(
			`/api/members/${encodeURIComponent(name)}/todos/${encodeURIComponent(id)}/close`,
			{ from, outcome: 'withdrawn', note },
		),
	updateState: (name: string, state: string) => put(`/api/members/${encodeURIComponent(name)}/state`, { state }),
	schedule: (name: string) => get<{ events: unknown[] }>(`/api/members/${encodeURIComponent(name)}/schedule`),
	addEvent: (
		name: string,
		input: {
			title: string;
			time: string;
			description?: string;
			recurrence?: { frequency: string; interval: number; endDate?: string };
			projectCode?: string;
			effort?: Effort;
			onTime?: boolean;
			mainLoop?: boolean;
		},
	) => post<{ id: string }>(`/api/members/${encodeURIComponent(name)}/schedule`, input),
	updateEvent: (
		name: string,
		id: string,
		patchBody: {
			title?: string;
			description?: string;
			time?: string;
			recurrence?: { frequency: string; interval: number; endDate?: string } | null;
			projectCode?: string;
			effort?: Effort | null;
			onTime?: boolean;
			mainLoop?: boolean;
		},
	) => patch(`/api/members/${encodeURIComponent(name)}/schedule/${encodeURIComponent(id)}`, patchBody),
	removeEvent: (name: string, id: string) =>
		del(`/api/members/${encodeURIComponent(name)}/schedule/${encodeURIComponent(id)}`),
	memos: () => get<{ items: Memo[] }>('/api/memos'),
	createMemo: (memo: MemoInput) => post<Memo>('/api/memos', memo),
	/** `postedAt` identifies the memo the index was read for; a mismatch is a 409. */
	updateMemo: (index: number, memo: MemoInput & { postedAt: string }) =>
		putJson<Memo>(`/api/memos/${index}`, memo),
	archiveMemo: (index: number) => post<{ archivedAs: string }>(`/api/memos/${index}/archive`, {}),
	projects: () => get<{ projects: Project[] }>('/api/projects'),
	createProject: (input: { code: string; name: string; description?: string; status?: string }) =>
		post<Project>('/api/projects', input),
	updateProject: (code: string, patchBody: { name?: string; description?: string; status?: string }) =>
		patch(`/api/projects/${encodeURIComponent(code)}`, patchBody),
	deleteProject: (code: string) => del(`/api/projects/${encodeURIComponent(code)}`),
	org: () => get<{ content: string }>('/api/org'),
	updateOrg: (content: string) => put('/api/org', { content }),
	tickets: () => get<TicketCounts | null>('/api/tickets'),
	sibling: () => get<SiblingInfo | null>('/api/sibling'),
	cycleStop: () => post<{ ok: boolean }>('/api/cycle/stop', {}),
	cyclePause: () => post<{ ok: boolean }>('/api/cycle/pause', {}),
	cycleResume: () => post<{ ok: boolean }>('/api/cycle/resume', {}),
	cycleStatus: () => get<{ stopPending: boolean; paused: boolean }>('/api/cycle/status'),
	/**
	 * Is a cycle in flight for this member, and is a chat already open? `sessionId` is the chat
	 * this tab has open: the poll keeps it alive, and reports it `gone` if it has ended.
	 */
	chatStatus: (member: string, sessionId?: string) =>
		get<ChatStatus>(
			`/api/chat/status?member=${encodeURIComponent(member)}${sessionId ? `&session=${encodeURIComponent(sessionId)}` : ''}`,
		),
	/**
	 * Start a chat. `continueFrom` makes it a continuation of one that has ended; `transcript` is
	 * this tab's copy of that conversation, used only if the dashboard has no record of it.
	 */
	startChat: (
		member: string,
		human: string,
		continuing?: { continueFrom: string; transcript: ChatTranscriptEntry[] },
	) => post<ChatSession>('/api/chat/sessions', { member, human, ...continuing }),
	/** Chat about a message or task: starts a chat, or adds the item to the one already open. */
	startChatAbout: (member: string, human: string, about: AboutRef) =>
		post<ChatSession>('/api/chat/sessions', { member, human, about }),
	chatTurn,
	/** End a chat: the member wraps up into state and todos, and the transcript is archived unless `persist` is false. */
	endChat: (id: string, persist = true) =>
		delJson<{ persisted: boolean; messageId?: string; wrappingUp?: boolean }>(
			`/api/chat/sessions/${encodeURIComponent(id)}${persist ? '' : '?persist=0'}`,
		),
	/** The cycle a member is in, or was in last if notes were sent to it, and those notes. */
	notes: (member: string) => get<MemberNotes>(`/api/members/${encodeURIComponent(member)}/notes`),
	/** `runId` is the cycle the sender was looking at; a 409 says it has ended. */
	sendNote: (member: string, note: { from: string; text: string; runId: string; wrapUp: boolean }) =>
		post<RunningNote>(`/api/members/${encodeURIComponent(member)}/notes`, note),
	/** A member's cycle and chat logs, newest first. */
	logs: (member: string) => get<LogEntry[]>(`/api/members/${encodeURIComponent(member)}/logs`),
	/**
	 * Part of one log: the last `tail` bytes by default, a `from`–`to` byte range
	 * to page back, or `from` alone to follow a running log from where the last
	 * read stopped.
	 */
	log: (member: string, name: string, range: { tail?: number; from?: number; to?: number } = {}) => {
		const q = new URLSearchParams();
		for (const [key, value] of Object.entries(range)) if (value !== undefined) q.set(key, String(value));
		const qs = q.toString();
		return get<LogChunk>(
			`/api/members/${encodeURIComponent(member)}/logs/${encodeURIComponent(name)}${qs ? `?${qs}` : ''}`,
		);
	},
	/** Status and headline of every member with a dashboard. */
	dashboards: () => get<OverviewRow[]>('/api/dashboards'),
	dashboard: (name: string) => get<DashboardView>(`/api/dashboards/${encodeURIComponent(name)}`),
	/** The same, running its feeds now rather than when they're next due. */
	refreshDashboard: (name: string) => post<DashboardView>(`/api/dashboards/${encodeURIComponent(name)}/refresh`, {}),
	dashboardComponent: (name: string, component: string) =>
		get<ComponentSource>(`/api/dashboards/${encodeURIComponent(name)}/components/${encodeURIComponent(component)}`),
	messagingInfo: () => get<MessagingInfo>('/api/messaging/info'),
	me: () => get<MeInfo>('/api/me'),
};
