/**
 * @typedef {Object} TodoItem
 * @property {string} id
 * @property {string} title
 * @property {string} [description]
 * @property {'pressing'|'today'|'thisWeek'|'later'} priority
 * @property {'blocked'} [status]
 * @property {string} [notes]
 * @property {string} [projectCode]
 * @property {string} [effort]
 * @property {boolean} [mainLoop] — a lane leaves it to the main loop
 * @property {string} [createdAt]
 * @property {string} [from] — who assigned it and is waiting on the answer; absent on the owner's own items
 * @property {string} [messageId] — the message that explains it
 * @property {string} [default] — what `from` will do if there is no answer
 * @property {string} [defaultBy] — ISO date after which the default goes ahead
 * @property {boolean} [urgent] — the owner's phone was paged
 */

/**
 * Everything that changes a todo list goes through these: the MCP tools, the
 * dashboard's REST routes and scripts/todo.mjs. `from` is always the caller's
 * identity, never something the caller typed.
 *
 * @typedef {Object} TasksAdapter
 * @property {(member: string) => Promise<TodoItem[]>} listTodos
 * @property {(member: string, input: { title: string, priority: string, description?: string, notes?: string, projectCode?: string, status?: 'blocked', effort?: string, mainLoop?: boolean }) => Promise<{ id: string }>} addTodo
 * @property {(member: string, id: string, patch: { title?: string, description?: string, priority?: string, notes?: string, projectCode?: string, status?: 'blocked' | null, effort?: string | null, mainLoop?: boolean }) => Promise<void>} updateTodo
 * @property {(member: string, id: string) => Promise<void>} removeTodo — an own item only
 * @property {(member: string, id: string, options?: { answer?: string, by?: string }) => Promise<{ messageId?: string }>} completeTodo
 * @property {(from: string, input: { member: string, title: string, priority: string, description?: string, messageId?: string, default?: string, defaultBy?: string, urgent?: boolean, projectCode?: string, mainLoop?: boolean }) => Promise<{ id: string }>} assignTodo
 * @property {(from: string) => Promise<(TodoItem & { member: string, overdue: boolean })[]>} listAssignedTodos
 * @property {(from: string, input: { member: string, id: string, outcome: 'answered'|'default-applied'|'withdrawn', note?: string }) => Promise<{ messageId?: string }>} closeAssignedTodo
 * @property {(member: string, priority: string, only?: { mainLoop?: boolean }) => Promise<boolean>} hasActionableTodos
 */

import { FileTasksAdapter } from './file.mjs';

/**
 * Create a tasks adapter based on configuration.
 *
 * Currently only the file adapter ships; see teamos/docs/tasks.md for the
 * MCP contract a future GitHub Issues / Linear / Jira adapter would implement.
 * `messaging` carries answers between members; without it the file adapter
 * uses the file-based mailboxes.
 */
export async function createTasksAdapter(adapterName, _config, teamDir, { messaging } = {}) {
	switch (adapterName) {
		case 'file':
			return new FileTasksAdapter(teamDir, { messaging });
		default:
			throw new Error(`Unknown tasks adapter: ${adapterName}. Available: file`);
	}
}
