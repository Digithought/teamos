export interface MemberSummary {
	name: string;
	title: string;
	roles: string[];
	type: 'ai' | 'human' | 'system';
	active: boolean;
	notes?: string;
	email?: string;
	inboxCount: number;
	/** Null when the list can't be read. */
	todoCount: number | null;
	blockedCount: number;
	eventCount: number;
}

/**
 * What a message to a human wants from them. `fyi`: nothing needed. `decide`:
 * a question from before questions were assigned tasks; it still loads and can
 * be answered, but can no longer be sent. Absent on replies and untagged mail.
 */
export type Ask = 'decide' | 'fyi';

/** Effort for the cycle that handles an item, lowest first. README § Model and effort. */
export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = (typeof EFFORT_LEVELS)[number];

export interface AskState {
	ask?: Ask;
	default?: string;
	defaultBy?: string;
	resolves?: string;
	resolvedBy?: string;
	resolution?: 'answered' | 'default-applied' | 'withdrawn';
	/** decide only: the sender paged the human's phone. */
	urgent?: boolean;
}

export interface MessageSummary extends AskState {
	id: string;
	from: string;
	to: string[];
	cc?: string[];
	subject: string;
	sentAt: string;
	projectCode?: string;
	effort?: Effort;
	hasParent: boolean;
	supersedes?: string[];
	supersededBy?: string;
}

export interface Message extends AskState {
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
	effort?: Effort;
	body: string;
	parent?: Message;
}

export type MailBox = 'inbox' | 'sent' | 'archives';

/** One message inside a thread group. No body — bodies load when the thread opens. */
export interface ThreadMessage extends AskState {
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
	/** Which of the viewed member's mailboxes hold this id. Empty = ancestor shown for context. */
	boxes: MailBox[];
	/** Reply distance from the root of its own chain, for indentation. */
	depth: number;
}

/** Messages sharing a subject, with their reply chains resolved through the master store. */
export interface Thread {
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

/** An open `decide` from before assigned tasks, which no task was made from yet. */
export interface NeedsItem {
	id: string;
	from: string;
	subject: string;
	sentAt: string;
	default: string;
	defaultBy: string;
	/** `defaultBy` has passed: the sender may apply the default now. */
	overdue: boolean;
	/** The sender marked it urgent and paged the human's phone. */
	urgent: boolean;
}

export interface FyiItem {
	id: string;
	from: string;
	subject: string;
	sentAt: string;
	preview: string;
}

export interface Attention {
	needs: NeedsItem[];
	fyi: FyiItem[];
	/** How many days back `fyi` reaches. */
	fyiDays: number;
}

/** Thread counts per mailbox filter, plus the raw inbox message count for the tab badge. */
export interface MailboxCounts {
	inbox: number;
	sent: number;
	archives: number;
	all: number;
	inboxMessages: number;
}

/** One thing said in a chat session, by the human or by the member. */
export interface ChatTranscriptEntry {
	role: 'human' | 'member';
	text: string;
	at: string;
}

/** What a chat can be opened on: a message, or a task on some member's list. */
export type AboutRef = { messageId: string } | { member: string; todoId: string };

export interface ChatAbout {
	kind: 'message' | 'task';
	title: string;
	/** The message, or the one the task is linked to. */
	messageId?: string;
	/** Whose list the task is on. */
	member?: string;
	todoId?: string;
	/** Who sent the message or assigned the task. */
	from?: string;
	at: string;
}

export interface ChatSession {
	id: string;
	member: string;
	human: string;
	startedAt: string;
	lastActiveAt: string;
	/** True while a turn's agent is still running. */
	busy: boolean;
	transcript: ChatTranscriptEntry[];
	/**
	 * Where this chat continued an earlier one: a divider before `transcript[index]`.
	 * `wrappedUp` means everything above it is already recorded in the member's state.
	 */
	breaks: { index: number; at: string; wrappedUp: boolean }[];
	/** The chat this one continues, and the archived record it threads onto. */
	continues: { id: string; messageId: string | null; at: string } | null;
	/** Messages and tasks the human opened it on, oldest first. */
	about: ChatAbout[];
	/** Cycles of this member that finished while the chat was open. */
	cycleCompletions: { at: string; exitCode: number }[];
}

/**
 * What happened to a chat that is no longer open. `unknown` means the dashboard has no
 * record of it (older than a day, or lost); the browser's copy of the conversation is then
 * all there is, and continuing seeds the new chat from it.
 */
export interface ChatGone {
	id: string;
	reason: 'idle' | 'ended' | 'discarded' | 'unknown';
	member?: string;
	human?: string;
	endedAt?: string;
	/** Set when the idle sweep ended it: which clock ran out, and minutes since the last turn. */
	idle?: { kind: 'unwatched' | 'quiet'; minutes: number } | null;
	/**
	 * The wrap-up turn: still `running`, `done`, `failed`, `interrupted` (the dashboard restarted
	 * under it), or `none` (nothing new to record).
	 */
	wrapUp?: 'running' | 'done' | 'failed' | 'interrupted' | 'none';
	/** The archived transcript this ending filed, if it filed one. */
	messageId?: string | null;
	turns?: number;
}

/**
 * Whether a scheduled cycle is in flight for the member, and any open chat.
 * `midCycle` is informational only — a chat runs beside a cycle, not after it.
 */
export interface ChatStatus {
	midCycle: boolean;
	since?: string;
	session: ChatSession | null;
	/** Set when the chat the polling tab has open is no longer open. */
	gone: ChatGone | null;
	/** Member files written since the chat opened (mtime), if a chat is open. */
	changedFiles: string[];
}

/** One stream event from a chat turn. `text` is the member speaking. */
export interface ChatEvent {
	/** `cycle` is out-of-band: a scheduled cycle of this member just finished. */
	kind: 'text' | 'tool' | 'thinking' | 'result' | 'done' | 'error' | 'cycle';
	content?: string;
	detail?: string;
	message?: string;
	exitCode?: number;
	answer?: string;
	event?: string;
	at?: string;
	/** On an `error`: the chat ended before the turn could run. */
	gone?: ChatGone;
}

export interface MessagingInfo {
	adapter: string;
}

export const PRIORITIES = ['pressing', 'today', 'thisWeek', 'later'] as const;
export type Priority = (typeof PRIORITIES)[number];

export interface TodoItem {
	id: string;
	title: string;
	priority: Priority;
	status?: 'blocked';
	notes?: string;
	description?: string;
	projectCode?: string;
	effort?: Effort;
	/** Left to the main loop by the lanes (README § Lanes). */
	mainLoop?: boolean;
	/** Who assigned it. Completing it sends them the answer. Absent on the owner's own items. */
	from?: string;
	createdAt?: string;
	/** The thread it belongs to; the answer is a reply there. */
	messageId?: string;
	/** What the asker does if there is no answer by `defaultBy`. */
	default?: string;
	defaultBy?: string;
	/** The asker paged the human's phone. */
	urgent?: boolean;
	/** `defaultBy` has passed: the asker may go ahead with the default. */
	overdue?: boolean;
}

/** `from` other than the list's owner makes it an assigned task. */
export interface NewTodo {
	title: string;
	priority: Priority;
	description?: string;
	projectCode?: string;
	effort?: Effort;
	mainLoop?: boolean;
	from?: string;
}

export interface ScheduleEvent {
	id: string;
	title: string;
	description?: string;
	time: string;
	recurrence?: { frequency: 'daily' | 'weekly' | 'monthly'; interval: number; endDate?: string };
	projectCode?: string;
	effort?: Effort;
	/** Runs its owner next once due (docs/schedule.md § On-time Events). */
	onTime?: boolean;
	/** Left to the main loop by the lanes (README § Lanes). */
	mainLoop?: boolean;
	isDue?: boolean;
	systemKey?: string;
}

export interface MemberDetail {
	name: string;
	profile: { meta: Record<string, unknown>; body: string };
	state: string;
	/** `error`: the list can't be read, so `items` is not the whole story. */
	todos: { items: TodoItem[]; error?: string };
	schedule: { events: ScheduleEvent[] };
}

export interface Memo {
	title: string;
	content: string;
	postedAt: string;
	revisedAt?: string;
	expiresAt?: string;
	importance: string;
	authorName: string;
	projectCodes?: string[];
}

export interface Project {
	code: string;
	name: string;
	description: string;
	status: string;
}

export type TicketCounts = Record<string, number>;

export interface SiblingInfo {
	name: string;
	url: string;
}
