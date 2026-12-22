import { api } from './api.js';
import { identity } from './identity.svelte.js';
import { router } from './router.svelte.js';
import type { AboutRef, NeedsItem, TodoItem } from './types.js';

/** How many tasks the viewer has open, for the nav badge. Zero unless they are a human member. */
class MyTasksCount {
	count = $state(0);
	#seq = 0;

	async refresh(me: string | null = identity.name) {
		const seq = ++this.#seq;
		if (!me) {
			this.count = 0;
			return;
		}
		try {
			const isHuman = (await api.members()).some((m) => m.name === me && m.type === 'human');
			const count = isHuman ? await countFor(me) : 0;
			if (seq === this.#seq) this.count = count;
		} catch {
			/* a badge is not worth an error; the next navigation tries again */
		}
	}
}

async function countFor(name: string): Promise<number> {
	const [{ items }, { needs }] = await Promise.all([api.todos(name), api.attention(name)]);
	return items.length + needs.length;
}

export const myTasks = new MyTasksCount();

/** What the chat pane should open on, handed from the button that was pressed to that pane. */
class ChatAboutRequest {
	pending = $state<{ partner: string; about: AboutRef } | null>(null);

	open(partner: string, about: AboutRef) {
		this.pending = { partner, about };
		router.navigate(`/member/${encodeURIComponent(partner)}?tab=chat`);
	}

	/** The request for this partner, once. */
	take(partner: string): AboutRef | null {
		if (this.pending?.partner !== partner) return null;
		const { about } = this.pending;
		this.pending = null;
		return about;
	}
}

export const chatAbout = new ChatAboutRequest();

/** An old question that never became a task, shaped like one. Answering it replies to the message. */
export function questionAsTodo(q: NeedsItem): TodoItem {
	return {
		id: q.id,
		title: q.subject,
		priority: 'today',
		from: q.from,
		createdAt: q.sentAt,
		messageId: q.id,
		default: q.default,
		defaultBy: q.defaultBy,
		urgent: q.urgent,
		overdue: q.overdue,
	};
}

/** Within a priority: urgent, then overdue, then whichever default is due first, then oldest. */
export function byUrgency(a: TodoItem, b: TodoItem): number {
	return (
		Number(!!b.urgent) - Number(!!a.urgent) ||
		Number(!!b.overdue) - Number(!!a.overdue) ||
		(a.defaultBy ?? '9999').localeCompare(b.defaultBy ?? '9999') ||
		(a.createdAt ?? '').localeCompare(b.createdAt ?? '')
	);
}
