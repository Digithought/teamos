import type { Effort } from './effort';

/**
 * A single todo item - only incomplete items are in the todo list.
 *
 * Never edit todo.json by hand while the team runs: use the MCP tools, the
 * dashboard or `scripts/todo.mjs`, which lock the file.
 */
export interface TodoItem {
	id: string;
	title: string;
	description?: string;
	priority: 'pressing' | 'today' | 'thisWeek' | 'later';
	status?: 'blocked';
	notes?: string;
	projectCode?: string;
	/** Effort for the cycle that handles this item; absent means the member's. */
	effort?: Effort;
	/** Only the main loop can do it (a browser, a test suite, a build, a dev server); lanes leave it. README § Lanes. */
	mainLoop?: boolean;
	/** ISO timestamp. Absent on items from before this was recorded. */
	createdAt?: string;
	/** Who assigned this and is waiting on the answer. Absent on the member's own items. */
	from?: string;
	/** The message that explains it. */
	messageId?: string;
	/** What `from` will do if there is no answer. Always set, with `defaultBy`, on a task for a human. */
	default?: string;
	/** ISO date (or date-time) after which the default goes ahead. */
	defaultBy?: string;
	/** The owner's phone was paged about this. */
	urgent?: boolean;
}

/** Root structure for todo.json */
export interface TodoList {
	items: TodoItem[];
}
