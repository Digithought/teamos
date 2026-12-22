import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { formatTodoForPrompt, renderMessage } from '../cycle.mjs';

/**
 * What a chat is about: a message or a task the human pressed "Chat about
 * this" on.
 *
 * The dashboard names the item; everything else is read here, so the browser
 * can neither choose what the member is told nor who the chat is with. The
 * member gets it as a section of its prompt (see `aboutLines`), never as a turn
 * the human appears to have typed.
 */

function aboutError(status, message) {
	const err = new Error(message);
	err.status = status;
	return err;
}

/** The roster entry the chat will be with, or an error saying why there can't be one. */
async function partnerNamed(teamDir, name, human) {
	const { members } = JSON.parse(await readFile(join(teamDir, 'members.json'), 'utf-8'));
	const found = (members ?? []).find((m) => m?.name === name);
	if (!found) throw aboutError(404, `${name} is no longer in members.json, so there is nobody to ask about this.`);
	if (found.name === human) throw aboutError(400, 'This one is your own; there is nobody else to ask about it.');
	if (found.type === 'human' || found.type === 'system') {
		throw aboutError(400, `${name} is a ${found.type} member. Only AI members can chat.`);
	}
	return found.name;
}

async function readMessage(messaging, id) {
	if (typeof id !== 'string' || !/^[\w.-]+$/.test(id)) throw aboutError(400, 'about.messageId is not a message id.');
	const msg = await messaging.readMessage(id).catch(() => null);
	if (!msg) throw aboutError(404, `Message ${id} was not found.`);
	return msg;
}

function messageText(msg) {
	const lines = [...renderMessage(msg, { heading: `Message: ${msg.subject || '(no subject)'}` })];
	if (msg.parent) {
		lines.push('', ...renderMessage(msg.parent, { heading: `It replies to: ${msg.parent.subject || '(no subject)'}`, headingLevel: '####' }));
	}
	return lines;
}

/** How the member settles a task: by closing one it assigned, or completing its own. */
function howToSettle(owner, task, partner) {
	if (task.from !== partner) {
		return `If this chat settles it, finish it with \`complete_todo\`.`;
	}
	return `You assigned this to ${owner}. If this chat settles it, close it with \`close_assigned_todo({ member: "${owner}", id: "${task.id}", outcome: "answered" })\`; nothing else will.`;
}

/**
 * Read the item a chat was opened on.
 *
 * @param {{ messageId?: string, member?: string, todoId?: string }} about
 * @param {{ human: string, teamDir: string, adapters: { messaging?: Object, tasks?: Object } }} context
 * @returns {Promise<{ partner: string, item: Object }>} who to talk to, and the
 *   item to keep on the session. `item.text` is for the prompt; the rest is for the pane.
 */
export async function resolveAbout(about, { human, teamDir, adapters }) {
	const at = new Date().toISOString();
	if (about?.messageId) {
		const msg = await readMessage(adapters.messaging, about.messageId);
		const partner = await partnerNamed(teamDir, msg.from, human);
		const linked = ((await adapters.tasks?.listAssignedTodos(partner)) ?? []).filter((t) => t.messageId === msg.id);
		return {
			partner,
			item: {
				kind: 'message',
				messageId: msg.id,
				title: msg.subject || '(no subject)',
				from: msg.from,
				at,
				text: [
					...messageText(msg),
					...linked.flatMap(({ member, overdue, ...task }) => ['', `It is also a task on ${member}'s list: "${task.title}". ${howToSettle(member, task, partner)}`]),
				].join('\n'),
			},
		};
	}
	if (about?.member && about?.todoId) {
		if (!adapters.tasks) throw aboutError(501, 'Tasks are unavailable.');
		const task = (await adapters.tasks.listTodos(String(about.member))).find((t) => t.id === about.todoId);
		if (!task) throw aboutError(404, `That task is no longer on ${about.member}'s list.`);
		const partner = await partnerNamed(teamDir, task.from ?? about.member, human);
		const msg = task.messageId ? await adapters.messaging?.readMessage(task.messageId).catch(() => null) : null;
		return {
			partner,
			item: {
				kind: 'task',
				member: about.member,
				todoId: task.id,
				...(msg ? { messageId: msg.id } : {}),
				title: task.title,
				...(task.from ? { from: task.from } : {}),
				at,
				text: [
					`### Task on ${about.member}'s list: ${task.title}`,
					'',
					formatTodoForPrompt(task, { forOwner: false }),
					'',
					howToSettle(about.member, task, partner),
					...(msg ? ['', ...messageText(msg)] : []),
				].join('\n'),
			},
		};
	}
	throw aboutError(400, 'about needs { messageId } or { member, todoId }.');
}

const keyOf = (item) => (item.kind === 'task' ? `task ${item.member} ${item.todoId}` : `message ${item.messageId}`);

/** Add an item, or replace it with this fresher reading when the chat already has it. */
export function addAbout(items, item) {
	return [...items.filter((i) => keyOf(i) !== keyOf(item)), item];
}

/** The items without the text only the member reads. */
export function aboutSummary(items = []) {
	return items.map(({ text, ...item }) => item);
}

/** The prompt section, empty for a chat about nothing in particular. */
export function aboutLines(items = [], human) {
	if (items.length === 0) return [];
	return [
		'',
		'## What This Chat Is About',
		'',
		`${human} pressed "Chat about this" on the item${items.length > 1 ? 's' : ''} below${items.length > 1 ? '; the last is the newest' : ''}. They see the title at the top of the chat, so "this" means it. They have not typed any of it: it is here for you to read, not something they said or asked for. It is shown as it stood at the time given.`,
		...items.flatMap((item) => ['', `_Opened ${item.at}_`, '', item.text]),
	];
}
