import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { FileMessagingAdapter } from '../messaging/file.mjs';
import { mutateTodos, readTodos, todoPath } from '../tasks/store.mjs';

export const id = '001-decides-to-tasks';
export const describe = 'put each open question to a human (ask: decide) on their task list';

/** Ids in a member's inbox and archives. One in neither was deleted, so they have dealt with it. */
async function mailboxIds(teamDir, member) {
	const ids = new Set();
	for (const box of ['inbox', 'archives']) {
		try {
			const { items } = JSON.parse(await readFile(join(teamDir, 'members', member, `${box}.json`), 'utf-8'));
			for (const entry of items ?? []) ids.add(entry?.id ?? entry);
		} catch {
			/* no such mailbox */
		}
	}
	return [...ids].filter((v) => typeof v === 'string').sort();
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
		for (const messageId of await mailboxIds(teamDir, human)) {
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
