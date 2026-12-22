import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { FileMessagingAdapter } from '../messaging/file.mjs';
import { mutateTodos, readTodos, todoPath } from '../tasks/store.mjs';

export const id = '001-decides-to-tasks';
export const describe = 'put each open question in a human inbox (ask: decide) on their task list';

/** Ids in a member's inbox. One they archived or deleted has been dealt with, even if nobody closed it. */
async function inboxIds(teamDir, member) {
	try {
		const { items } = JSON.parse(await readFile(join(teamDir, 'members', member, 'inbox.json'), 'utf-8'));
		return [...new Set((items ?? []).map((entry) => entry?.id ?? entry))].filter((v) => typeof v === 'string').sort();
	} catch {
		return []; // no such mailbox
	}
}

function toTask(msg) {
	return {
		// Derived, so the same question makes the same task on any machine.
		id: `${msg.id}-task`,
		title: msg.subject?.trim() || `Question from ${msg.from}`,
		priority: msg.urgent ? 'pressing' : 'thisWeek',
		...(msg.projectCode ? { projectCode: msg.projectCode } : {}),
		...(msg.sentAt ? { createdAt: msg.sentAt } : {}),
		from: msg.from,
		messageId: msg.id,
		...(msg.default ? { default: msg.default } : {}),
		...(msg.defaultBy ? { defaultBy: msg.defaultBy } : {}),
		...(msg.urgent ? { urgent: true } : {}),
	};
}

export async function run({ teamDir, dryRun, log, backup }) {
	const messaging = new FileMessagingAdapter(teamDir);
	const [humans, system] = [await messaging.humanMembers(), await messaging.systemMembers()];
	let made = 0;
	for (const human of [...humans].sort()) {
		const existing = await readTodos(teamDir, human, { strict: true });
		const hasTask = (items, msg) => items.some((i) => i?.messageId === msg.id && i.from === msg.from);
		const tasks = [];
		for (const messageId of await inboxIds(teamDir, human)) {
			const msg = await messaging.readMessage(messageId, { inlineParent: false }).catch(() => null);
			if (msg?.ask !== 'decide' || msg.resolvedBy || msg.supersededBy) continue;
			if (msg.from === human || system.has(msg.from)) continue;
			if (![...(msg.to ?? []), ...(msg.cc ?? [])].includes(human)) continue;
			if (hasTask(existing, msg)) continue;
			tasks.push(toTask(msg));
		}
		for (const t of tasks) log(`${human}: "${t.title}" from ${t.from}${t.defaultBy ? `, default after ${t.defaultBy}` : ''}`);
		made += tasks.length;
		if (dryRun || tasks.length === 0) continue;
		await backup(todoPath(teamDir, human));
		await mutateTodos(teamDir, human, (items) => {
			items.push(...tasks.filter((t) => !hasTask(items, { id: t.messageId, from: t.from })));
		});
	}
	log(`${made} task(s)${dryRun ? ' would be' : ''} added`);
}
