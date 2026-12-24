import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isEffort, optionalEffort, patchEffort } from '../effort.mjs';
import { lockState } from '../lock.mjs';
import { FileMessagingAdapter } from '../messaging/file.mjs';
import { notifyUrgent } from '../messaging/push.mjs';
import { PRIORITY_ORDER } from '../scheduler.mjs';
import { matchesMainLoop, optionalFlag } from '../util.mjs';
import { checkDefault, isOverdue, oneLine } from './deadline.mjs';
import { membersWithLists, mutateTodos, readTodos } from './store.mjs';

/**
 * File-based tasks adapter.
 *
 * Implements the per-member todo protocol described in teamos/docs/tasks.md:
 *   - One file per member at team/members/<name>/todo.json
 *   - Stores only open items (completion removes the item)
 *   - Opaque ids shaped `<isoTimestamp>-<4charRand>` (matches message ids)
 *   - An item with `from` was assigned by another member: finishing it sends
 *     them an answer, and only they can withdraw it
 *
 * Every change goes through `mutateTodos` (store.mjs), which locks the file
 * across processes. Sending a message can itself close linked tasks, so it is
 * never done while holding that lock; `_claim` keeps two processes from
 * settling the same assigned item at once.
 *
 * Agents never touch this file directly — they go through the MCP tools
 * wired up in scripts/lib/messaging/mcp-server.mjs. The runner reads it
 * via `listTodos` when building the cycle prompt.
 */

function makeTodoId() {
	const iso = new Date().toISOString().replace(/:/g, '-');
	const rand = Math.random().toString(36).slice(2, 6).padEnd(4, '0');
	return `${iso}-${rand}`;
}

function isValidPriority(p) {
	return PRIORITY_ORDER.includes(p);
}

function sanitizeItem(item) {
	const out = {
		id: typeof item.id === 'string' && item.id ? item.id : makeTodoId(),
		title: typeof item.title === 'string' ? item.title : '',
		priority: isValidPriority(item.priority) ? item.priority : 'later',
	};
	if (typeof item.description === 'string' && item.description) out.description = item.description;
	if (item.status === 'blocked') out.status = 'blocked';
	if (typeof item.notes === 'string' && item.notes) out.notes = item.notes;
	if (typeof item.projectCode === 'string' && item.projectCode) out.projectCode = item.projectCode;
	if (isEffort(item.effort)) out.effort = item.effort;
	if (item.mainLoop === true) out.mainLoop = true;
	for (const key of ['createdAt', 'from', 'messageId', 'default', 'defaultBy']) {
		if (typeof item[key] === 'string' && item[key]) out[key] = item[key];
	}
	if (item.urgent === true) out.urgent = true;
	return out;
}

/** Set when an item is assigned, and never changed after: they are the question as it was put. */
const FIXED_FIELDS = ['from', 'createdAt', 'messageId', 'default', 'defaultBy', 'urgent'];

export const CLOSE_OUTCOMES = ['answered', 'default-applied', 'withdrawn'];

/** The caller's mistake. `status` lets the dashboard answer with the right HTTP code. */
export class TaskError extends Error {
	constructor(message, status = 400) {
		super(message);
		this.name = 'TaskError';
		this.status = status;
	}
}

function fail(message, status) {
	throw new TaskError(message, status);
}

const optionalLine = (value) => (value == null ? undefined : oneLine(value) || undefined);

const HUMAN_HOW_TO =
	'A task for a human is one question that stands on its own: say what this is, where it lives (ticket path, file, message id, commit), what has happened so far, why it matters now, and the options.';

const URGENT_HOW_TO =
	"`urgent: true` pages the human's phone. Use it only when the fix needs something only they can do or approve AND waiting until they next look at their tasks would cause real harm (an outage, money, security, data loss, launch-day breakage).";

export class FileTasksAdapter {
	/**
	 * @param {string} teamDir
	 * @param {{ messaging?: Object, push?: (msg: Object) => Promise<unknown> }} [options] —
	 *   `messaging` carries answers and notes to the other member; `push` pages
	 *   the human about an urgent task (see push.mjs). Tests stub them.
	 */
	constructor(teamDir, { messaging, push } = {}) {
		this.teamDir = teamDir;
		this.messaging = messaging ?? new FileMessagingAdapter(teamDir);
		this._push = push ?? ((msg) => notifyUrgent(teamDir, msg));
	}

	/** Load items, giving any legacy item without an id one that sticks. Throws when the list can't be read. */
	async _loadNormalized(member) {
		const items = await readTodos(this.teamDir, member, { strict: true });
		if (items.every((item) => typeof item.id === 'string' && item.id)) return items;
		return mutateTodos(this.teamDir, member, (current) => {
			current.forEach((item, idx) => {
				if (!(typeof item.id === 'string' && item.id)) current[idx] = { ...item, id: makeTodoId() };
			});
			return [...current];
		});
	}

	async _find(op, member, id) {
		if (!id) fail(`${op}: id is required`);
		const item = (await this._loadNormalized(member)).find((i) => i.id === id);
		if (!item) fail(`${op}: ${id} is not in ${member}'s todo list`, 404);
		return item;
	}

	/** Remove an item; false when something else already did. */
	async _remove(member, id) {
		return mutateTodos(this.teamDir, member, (items) => {
			const idx = items.findIndex((i) => i.id === id);
			if (idx === -1) return false;
			items.splice(idx, 1);
			return true;
		});
	}

	/** One process at a time settles an assigned item, so its asker hears once. */
	_claim(id, fn) {
		return lockState(this.teamDir, `settle-${id.replace(/[^A-Za-z0-9._-]/g, '_')}`, fn);
	}

	/** members.json entries by name. */
	async _roster() {
		try {
			const { members } = JSON.parse(await readFile(join(this.teamDir, 'members.json'), 'utf-8'));
			return new Map((members ?? []).filter((m) => typeof m?.name === 'string').map((m) => [m.name, m]));
		} catch {
			return new Map();
		}
	}

	async listTodos(member) {
		const items = await this._loadNormalized(member);
		// Sort by priority (pressing → later); blocked items after actionable
		// within each priority; insertion order is the final tiebreaker.
		const indexed = items.map((item, idx) => ({ item, idx }));
		indexed.sort((a, b) => {
			const pa = PRIORITY_ORDER.indexOf(a.item.priority);
			const pb = PRIORITY_ORDER.indexOf(b.item.priority);
			if (pa !== pb) return pa - pb;
			const ba = a.item.status === 'blocked' ? 1 : 0;
			const bb = b.item.status === 'blocked' ? 1 : 0;
			if (ba !== bb) return ba - bb;
			return a.idx - b.idx;
		});
		return indexed.map((e) => e.item);
	}

	async addTodo(member, input) {
		if (!input || typeof input.title !== 'string' || !input.title.trim()) {
			fail('add_todo: title is required');
		}
		if (!isValidPriority(input.priority)) {
			fail(`add_todo: priority must be one of ${PRIORITY_ORDER.join(', ')}`);
		}
		const effort = optionalEffort(input.effort, 'add_todo');
		const item = sanitizeItem({
			id: makeTodoId(),
			title: input.title.trim(),
			priority: input.priority,
			description: input.description,
			notes: input.notes,
			projectCode: input.projectCode,
			status: input.status === 'blocked' ? 'blocked' : undefined,
			effort,
			mainLoop: optionalFlag(input.mainLoop, 'mainLoop', 'add_todo'),
			createdAt: new Date().toISOString(),
		});
		await mutateTodos(this.teamDir, member, (items) => void items.push(item));
		return { id: item.id };
	}

	async updateTodo(member, id, patch) {
		if (!id) fail('update_todo: id is required');
		const fixed = FIXED_FIELDS.filter((key) => patch[key] !== undefined);
		if (fixed.length > 0) fail(`update_todo: ${fixed.join(', ')} can't be changed after the item is created`);
		await mutateTodos(this.teamDir, member, (items) => {
			const idx = items.findIndex((i) => i.id === id);
			if (idx === -1) fail(`update_todo: ${id} is not in ${member}'s todo list`, 404);
			items[idx] = this._patched(items[idx], patch);
		});
	}

	_patched(current, patch) {
		if (current.from && (patch.title !== undefined || patch.description !== undefined)) {
			fail(`update_todo: ${current.from} assigned this item, so its title and description are theirs. You can change its priority, status or notes.`);
		}
		const next = { ...current };

		if (patch.title !== undefined) {
			if (typeof patch.title !== 'string' || !patch.title.trim()) {
				fail('update_todo: title cannot be empty');
			}
			next.title = patch.title.trim();
		}
		if (patch.description !== undefined) {
			if (patch.description === null || patch.description === '') next.description = undefined;
			else next.description = String(patch.description);
		}
		if (patch.priority !== undefined) {
			if (!isValidPriority(patch.priority)) {
				fail(`update_todo: priority must be one of ${PRIORITY_ORDER.join(', ')}`);
			}
			next.priority = patch.priority;
		}
		if (patch.notes !== undefined) {
			if (patch.notes === null || patch.notes === '') next.notes = undefined;
			else next.notes = String(patch.notes);
		}
		if (patch.projectCode !== undefined) {
			if (patch.projectCode === null || patch.projectCode === '') next.projectCode = undefined;
			else next.projectCode = String(patch.projectCode);
		}
		if (patch.status !== undefined) {
			if (patch.status === null) next.status = undefined;
			else if (patch.status === 'blocked') next.status = 'blocked';
			else fail('update_todo: status must be "blocked" or null');
		}
		patchEffort(next, patch.effort, 'update_todo');
		const mainLoop = optionalFlag(patch.mainLoop, 'mainLoop', 'update_todo');
		if (mainLoop !== undefined) next.mainLoop = mainLoop || undefined;
		return next;
	}

	/** Drop a member's own item without finishing it. An assigned one needs an answer instead. */
	async removeTodo(member, id) {
		const item = await this._find('remove_todo', member, id);
		if (item.from) fail(`remove_todo: ${item.from} is waiting on this item. Complete it with an answer, even if the answer is no.`);
		await this._remove(member, id);
	}

	/**
	 * Finish an item. An assigned one needs `answer`, which goes to its asker
	 * as a message first; the item is removed only once that has been sent, so
	 * a failure can't lose the answer.
	 *
	 * @param {string} member
	 * @param {string} id
	 * @param {{ answer?: string, by?: string }} [options] — `by`: who is
	 *   completing it, when that may not be `member` (the clerk tidies other
	 *   lists). Nobody answers for someone else.
	 * @returns {Promise<{ messageId?: string }>} the answer's message id, if one was sent
	 */
	async completeTodo(member, id, { answer, by = member } = {}) {
		if (!(await this._find('complete_todo', member, id)).from) {
			await this._remove(member, id);
			return {};
		}
		return this._claim(id, async () => {
			const item = await this._find('complete_todo', member, id);
			if (by !== member) fail(`complete_todo: ${item.from} asked ${member} for this, so only ${member} can answer it`, 403);
			const text = typeof answer === 'string' ? answer.trim() : '';
			if (!text) {
				fail(`complete_todo: ${item.from} assigned this item and is waiting on it. Pass \`answer\`: it is sent to them as a message, then the item is removed.`);
			}
			// An asker who has left the team can't be told, and shouldn't pin the item here for ever.
			const sent = (await this._roster()).has(item.from) ? await this._sendAnswer(member, item, text) : null;
			// Answering an old decide closes its tasks too, so this may be gone already.
			await this._remove(member, id);
			return sent ? { messageId: sent.id } : {};
		});
	}

	async _sendAnswer(member, item, text) {
		const footer = [`Answers the task "${item.title}" (${item.id}).`];
		if (item.default) footer.push(`Its default was: ${item.default}`);
		const replyTo = await this._existingMessage(item.messageId);
		return this.messaging.sendMessage(
			{
				from: member,
				to: [item.from],
				replyTo,
				subject: replyTo ? undefined : `Answer: ${item.title}`,
				body: `${text}\n\n---\n${footer.join(' ')}`,
				projectCode: item.projectCode,
			},
			// They asked, so this is a reply even when no message started it.
			{ answersTask: true },
		);
	}

	/** `id` when that message can still be read. A reply to a deleted one would dangle. */
	async _existingMessage(id) {
		if (!id) return undefined;
		return this.messaging.readMessage(id, { inlineParent: false }).then(
			() => id,
			() => undefined,
		);
	}

	/**
	 * Put a task on another member's list.
	 *
	 * @param {string} from — the caller, never taken from tool input
	 * @param {Object} input
	 */
	async assignTodo(from, input) {
		const op = 'assign_todo';
		const { member, priority } = input ?? {};
		const title = optionalLine(input?.title);
		const description = typeof input?.description === 'string' && input.description.trim() ? input.description.trim() : undefined;
		const messageId = optionalLine(input?.messageId);
		const question = { default: optionalLine(input?.default), defaultBy: optionalLine(input?.defaultBy) };

		const roster = await this._roster();
		const named = (role, name) => {
			const found = roster.get(name);
			if (found) return found;
			const close = [...roster.keys()].find((n) => n.toLowerCase() === String(name ?? '').toLowerCase());
			return fail(`${op}: ${role} ${JSON.stringify(name ?? null)} is not in members.json${close ? `; did you mean "${close}"?` : ` (known: ${[...roster.keys()].join(', ')})`}`);
		};
		const asker = named('the caller', from);
		const target = named('member', member);
		if (asker.type === 'system') fail(`${op}: ${from} is a system member and assigns nothing`, 403);
		if (target.type === 'system') fail(`${op}: ${member} is a system member and reads nothing. Ask someone who can act.`);
		if (from === member) fail(`${op}: that is your own list; use add_todo`);
		if (target.type === 'ai' && target.active === false) fail(`${op}: ${member} is not active, so nobody would work on it. Ask someone who is.`);

		if (!title) fail(`${op}: title is required: one line, readable on its own in a list`);
		if (!isValidPriority(priority)) fail(`${op}: priority must be one of ${PRIORITY_ORDER.join(', ')}`);
		if (!description && !messageId) {
			fail(`${op}: say what you need in \`description\`, or pass the \`messageId\` of the message that does.${target.type === 'human' ? ` ${HUMAN_HOW_TO}` : ''}`);
		}
		if (messageId && !(/^[\w.-]+$/.test(messageId) && (await this._existingMessage(messageId)))) {
			fail(`${op}: message ${messageId} not found`);
		}
		const isHuman = target.type === 'human';
		if (isHuman || question.default || question.defaultBy) {
			checkDefault(question, isHuman ? `a task for ${member}, a human member,` : 'a task with a default', (text) =>
				fail(`${op}: ${text}${isHuman ? `\n${HUMAN_HOW_TO}` : ''}`),
			);
		}
		if (input.urgent != null && typeof input.urgent !== 'boolean') fail(`${op}: urgent must be true or left out. ${URGENT_HOW_TO}`);
		if (input.urgent && !isHuman) fail(`${op}: urgent is only for a human member. ${URGENT_HOW_TO} For ${member}, use priority "pressing".`);

		const item = sanitizeItem({
			id: makeTodoId(),
			title,
			priority,
			description,
			projectCode: optionalLine(input.projectCode),
			mainLoop: optionalFlag(input.mainLoop, 'mainLoop', op),
			createdAt: new Date().toISOString(),
			from,
			messageId,
			...question,
			urgent: input.urgent,
		});
		await mutateTodos(this.teamDir, member, (items) => void items.push(item));
		if (item.urgent) {
			// The task is stored; a failed page is logged by the notifier and must not undo it.
			await Promise.resolve(this._push({ id: item.id, from, to: [member], subject: title, ask: 'decide', urgent: true })).catch(() => {});
		}
		return { id: item.id };
	}

	/**
	 * Open items `from` has put on other members' lists: overdue first, then
	 * the soonest default, then the oldest. It only looks: every member's loop
	 * runs this over everyone's list, so a broken one is skipped, not repaired.
	 */
	async listAssignedTodos(from) {
		const out = [];
		for (const member of await membersWithLists(this.teamDir)) {
			if (member === from) continue;
			for (const item of await readTodos(this.teamDir, member)) {
				if (item.from === from && item.id) out.push({ member, ...item, overdue: isOverdue(item) });
			}
		}
		// Compared as plain strings: ISO dates sort in time order, and '~' after all of them.
		const key = (i) => `${i.overdue ? 0 : 1} ${i.defaultBy ?? '~'} ${i.createdAt ?? ''}`;
		return out.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
	}

	/**
	 * The asker closes an item they assigned. Its owner is told when that
	 * changes something for them: a default went ahead, or the question was
	 * withdrawn with a reason. An `answered` one they settled themselves.
	 *
	 * @param {string} from — the caller, never taken from tool input
	 * @param {{ member: string, id: string, outcome: string, note?: string }} input
	 * @returns {Promise<{ messageId?: string }>} the note's message id, if one was sent
	 */
	async closeAssignedTodo(from, { member, id, outcome, note } = {}) {
		const op = 'close_assigned_todo';
		if (!CLOSE_OUTCOMES.includes(outcome)) fail(`${op}: outcome must be one of ${CLOSE_OUTCOMES.join(', ')}`);
		if (!member || !(await membersWithLists(this.teamDir)).includes(member)) fail(`${op}: ${JSON.stringify(member ?? null)} is not a member with a todo list`);
		await this._find(op, member, id);
		return this._claim(id, async () => {
			const item = await this._find(op, member, id);
			if (item.from !== from) {
				fail(`${op}: ${item.from ? `${item.from} assigned` : 'nobody assigned'} ${id}, so ${from} can't close it`, 403);
			}
			const text = typeof note === 'string' ? note.trim() : '';
			if (outcome === 'default-applied') {
				if (!item.defaultBy) fail(`${op}: this item has no default to apply`);
				if (!isOverdue(item)) {
					fail(`${op}: the default is not due until after ${item.defaultBy}. Wait for an answer until then, or close it as "withdrawn" if the question is moot.`);
				}
				if (!text) fail(`${op}: \`note\` is required: tell ${member} what you did`);
			}

			let sent = null;
			// Nobody reads the mail of an owner who has left the team.
			const owner = (await this._roster()).get(member);
			if (text && owner && outcome !== 'answered') {
				const verb = outcome === 'default-applied' ? 'Default applied' : 'Withdrawn';
				sent = await this.messaging.sendMessage({
					from,
					to: [member],
					replyTo: await this._existingMessage(item.messageId),
					subject: `${verb}: ${item.title}`,
					body: `${text}\n\n---\nCloses the task "${item.title}" (${item.id}).${item.default ? ` Its default was: ${item.default}` : ''}`,
					projectCode: item.projectCode,
					ask: owner.type === 'human' ? 'fyi' : undefined,
				});
			}
			// A question from before tasks is also an open `decide` message; close both.
			if (item.messageId) await this.messaging.closeDecide?.(item.messageId, { from, by: sent?.id, resolution: outcome });
			await this._remove(member, id);
			return sent ? { messageId: sent.id } : {};
		});
	}

	/** `mainLoop`: count only items with (true) or without (false) that mark. */
	async hasActionableTodos(member, priority, { mainLoop } = {}) {
		const items = await readTodos(this.teamDir, member);
		const ceiling = PRIORITY_ORDER.indexOf(priority);
		if (ceiling < 0) return false;
		return items.some(
			(i) => i.status !== 'blocked' && PRIORITY_ORDER.indexOf(i.priority) <= ceiling && matchesMainLoop(i, mainLoop),
		);
	}
}
