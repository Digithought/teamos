import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cycleEffort, highestEffort, memberSettings } from './effort.mjs';
import { heavyLaneHasWork, isMainLoopsTurn, leavesMarked } from './lane.mjs';
import { hasUnseenMemos } from './memos.mjs';
import { PRIORITY_ORDER } from './scheduler.mjs';
import { matchesMainLoop, pathExists } from './util.mjs';

// ─── Member discovery ──────────────────────────────────────────────────────────

export async function loadMembers(teamDir) {
	const content = await readFile(join(teamDir, 'members.json'), 'utf-8');
	const manifest = JSON.parse(content);
	return manifest.members.filter((m) => m.active && m.type === 'ai');
}

// ─── Work detection ────────────────────────────────────────────────────────────

/** Priority of inbox mail that only Cc's the member — it waits like a `today` todo. */
export const CC_PRIORITY = 'today';

/** Priority at which a task assigned to someone else wakes its asker once `defaultBy` has passed. */
export const OVERDUE_PRIORITY = 'today';

/** Tasks `member` assigned whose default is due. */
async function overdueAssigned(member, tasksAdapter) {
	if (!tasksAdapter?.listAssignedTodos) return [];
	return (await tasksAdapter.listAssignedTodos(member)).filter((t) => t.overdue);
}

/** To-addressed mail is pressing; mail on which the member is only Cc'd is CC_PRIORITY. */
export function inboxPriority(summary, member) {
	return summary.to?.includes(member) ? 'pressing' : CC_PRIORITY;
}

/**
 * Check if a member has work at the given priority level.
 *
 * Inbox work is weighed by the member's role on each message (see
 * `inboxPriority`). Without a messaging adapter, inbox.json is read directly
 * and any id counts — no role is known there.
 *
 * @param {Object} [adapters] — the wake-signal adapters: `messaging`, `tasks`,
 *   `schedule`, `triggers`, `watches`. Each is optional; `adapters.tasks`, when
 *   provided, checks todos through the adapter contract (`hasActionableTodos`)
 *   instead of reading todo.json directly.
 * @param {{ lane?: unknown }} [options] — `lane`: set when a lane asks. Items
 *   marked `mainLoop` are no work for it, and a member whose turn it is in the
 *   main loop has none. For a heavy lane only marked items are (lane.mjs).
 */
export async function memberHasWork(memberName, priority, teamDir, adapters = {}, { lane } = {}) {
	if (lane?.heavy) return heavyLaneHasWork(teamDir, memberName, priority, adapters);
	if (lane && (await isMainLoopsTurn(teamDir, memberName, adapters))) return false;
	const only = lane ? { mainLoop: false } : {};
	const memberDir = join(teamDir, 'members', memberName);
	const priorityIdx = PRIORITY_ORDER.indexOf(priority);

	// Check the inbox for messages at this priority or higher
	if (adapters.messaging) {
		const inbox = await adapters.messaging.listInbox(memberName);
		if (inbox.some((m) => PRIORITY_ORDER.indexOf(inboxPriority(m, memberName)) <= priorityIdx)) return true;
	} else {
		const inboxJson = join(memberDir, 'inbox.json');
		if (await pathExists(inboxJson)) {
			try {
				const data = JSON.parse(await readFile(inboxJson, 'utf-8'));
				if (Array.isArray(data.items) && data.items.length > 0) return true;
			} catch {
				/* ignore */
			}
		}
	}

	// Check todos at this priority or higher
	if (adapters.tasks) {
		if (await adapters.tasks.hasActionableTodos(memberName, priority, only)) return true;
	} else {
		const todoPath = join(memberDir, 'todo.json');
		if (await pathExists(todoPath)) {
			try {
				const todos = JSON.parse(await readFile(todoPath, 'utf-8'));
				const isWork = (t) =>
					t.status !== 'blocked' && PRIORITY_ORDER.indexOf(t.priority) <= priorityIdx && matchesMainLoop(t, only.mainLoop);
				if (todos.items.some(isWork)) return true;
			} catch {
				/* ignore */
			}
		}
	}

	// Check tasks this member put on others' lists: one whose defaultBy has passed
	// is now the member's move (apply the default and close it).
	if (PRIORITY_ORDER.indexOf(OVERDUE_PRIORITY) <= priorityIdx && (await overdueAssigned(memberName, adapters.tasks)).length > 0)
		return true;

	// Check schedule for due events — always via adapter so the contract stays
	// stable across file / calendar backends.
	if (adapters.schedule) {
		if (await adapters.schedule.hasDueEvents(memberName, new Date(), only)) return true;
	}

	// Check commit triggers — new commits matching a member's subscriptions at
	// this priority or higher count as work.
	if (adapters.triggers) {
		if (await adapters.triggers.hasPendingMatches(memberName, priority)) return true;
	}

	// Check watches — a probe whose result changed since the member was last
	// woken counts as work at the watch's priority. Probes are not run here;
	// the runner polls them between cycles.
	if (adapters.watches) {
		if (await adapters.watches.hasPendingObservations(memberName, priority)) return true;
	}

	// Check memos — an unseen high (today) or critical (pressing) memo wakes the
	// member; lower importances wait for its next cycle. See memos.mjs.
	if (await hasUnseenMemos(teamDir, memberName, priority)) return true;

	return false;
}

/**
 * The work items a cycle at `priority` serves — the same sources `memberHasWork` weighs — each as
 * `{ source, effort? }`. `effort` is the item's own override (effort.mjs). An unseen memo carries
 * none, but it still counts: it is work at the member's own effort. In a `lane`, unless a heavy
 * one, items marked `mainLoop` are left out.
 */
export async function cycleWorkItems(memberName, priority, teamDir, adapters = {}, { lane } = {}) {
	const only = leavesMarked(lane) ? { mainLoop: false } : {};
	const ceiling = PRIORITY_ORDER.indexOf(priority);
	const within = (p) => PRIORITY_ORDER.indexOf(p) <= ceiling;
	const items = [];
	if (adapters.messaging) {
		for (const m of await adapters.messaging.listInbox(memberName)) {
			if (within(inboxPriority(m, memberName))) items.push({ source: `message "${m.subject}"`, effort: m.effort });
		}
	}
	if (adapters.tasks) {
		// An unreadable list is no reason to skip the rest; the cycle's prompt says it is broken.
		for (const t of await adapters.tasks.listTodos(memberName).catch(() => [])) {
			if (t.status === 'blocked' || !within(t.priority) || !matchesMainLoop(t, only.mainLoop)) continue;
			items.push({ source: `todo "${t.title}"`, effort: t.effort });
		}
		// `effort` on these is the other member's setting, not this one's.
		if (within(OVERDUE_PRIORITY)) {
			for (const t of await overdueAssigned(memberName, adapters.tasks)) items.push({ source: `overdue task "${t.title}"` });
		}
	}
	if (adapters.schedule) {
		for (const e of await adapters.schedule.listEvents(memberName)) {
			if (e.isDue && matchesMainLoop(e, only.mainLoop)) items.push({ source: `event "${e.title}"`, effort: e.effort });
		}
	}
	if (adapters.triggers) {
		const matches = await adapters.triggers.pendingMatches(memberName);
		if (matches.length > 0) {
			const byId = new Map((await adapters.triggers.listTriggers(memberName)).map((t) => [t.id, t]));
			for (const m of matches) {
				if (!within(m.priority)) continue;
				const effort = highestEffort(m.matchedTriggerIds.map((id) => byId.get(id)?.effort));
				items.push({ source: `commit ${m.shortHash}`, effort });
			}
		}
	}
	if (adapters.watches) {
		for (const o of await adapters.watches.pendingObservations(memberName)) {
			if (within(o.priority)) items.push({ source: `watch ${o.probe}`, effort: o.effort });
		}
	}
	if (await hasUnseenMemos(teamDir, memberName, priority)) items.push({ source: 'memo' });
	return items;
}

/**
 * Model and effort for one member's cycle at `priority`: the profile over the run-wide `base`,
 * then the highest effort among the work items. `setBy` names the items that moved the effort.
 */
export async function resolveCycleSettings(memberName, priority, teamDir, adapters, base, options) {
	const member = await memberSettings(teamDir, memberName, base);
	const items = await cycleWorkItems(memberName, priority, teamDir, adapters, options);
	const { effort, setBy } = cycleEffort(member.effort, items);
	return { model: member.model, effort, setBy };
}

export async function getMembersWithWork(members, priority, teamDir, adapters = {}, options = {}) {
	const results = [];
	for (const member of members) {
		if (await memberHasWork(member.name, priority, teamDir, adapters, options)) {
			results.push(member);
		}
	}
	return results;
}

// ─── System-injected schedule events ──────────────────────────────────────────

const SELF_ASSESSMENT_TITLE = 'Weekly Self-Assessment';
const DAILY_CHECKIN_TITLE = 'Daily Check-in';

// Stable identity for these events, independent of title/cadence — see the
// `systemKey` note in schedule/file.mjs for why title matching broke this.
const SELF_ASSESSMENT_KEY = 'self-assessment';
const DAILY_CHECKIN_KEY = 'daily-checkin';

function nextFriday(from = new Date()) {
	const d = new Date(from);
	d.setUTCHours(18, 0, 0, 0);
	const day = d.getUTCDay();
	const daysUntilFri = (5 - day + 7) % 7 || 7;
	d.setUTCDate(d.getUTCDate() + daysUntilFri);
	return d;
}

function nextMorning(from = new Date()) {
	const d = new Date(from);
	d.setUTCHours(9, 0, 0, 0);
	d.setUTCDate(d.getUTCDate() + 1);
	return d;
}

export async function ensureSelfAssessmentEvents(members, scheduleAdapter) {
	let added = 0;
	for (const member of members) {
		if (await scheduleAdapter.hasEventWithSystemKey(member.name, SELF_ASSESSMENT_KEY)) continue;
		// Skip the first occurrence so a freshly-added member doesn't immediately
		// think it needs to self-assess on its first cycle.
		const first = nextFriday(new Date());
		first.setUTCDate(first.getUTCDate() + 7);
		await scheduleAdapter.addEvent(member.name, {
			title: SELF_ASSESSMENT_TITLE,
			description: 'Conduct a weekly self-assessment following the rules in teamos/agent-rules/self-assessment.md.',
			time: first.toISOString(),
			recurrence: { frequency: 'weekly', interval: 1 },
			systemKey: SELF_ASSESSMENT_KEY,
		});
		added++;
	}
	if (added > 0) {
		console.log(`[runner] Added self-assessment schedule event to ${added} member(s).`);
	}
}

export async function ensureDailyCheckinEvents(members, scheduleAdapter) {
	let added = 0;
	for (const member of members) {
		if (await scheduleAdapter.hasEventWithSystemKey(member.name, DAILY_CHECKIN_KEY)) continue;
		// Skip the first occurrence so a freshly-added member doesn't immediately
		// think it needs to check in on its first cycle.
		const first = nextMorning(new Date());
		first.setUTCDate(first.getUTCDate() + 1);
		await scheduleAdapter.addEvent(member.name, {
			title: DAILY_CHECKIN_TITLE,
			description: 'Daily check-in following the rules in teamos/agent-rules/daily-checkin.md.',
			time: first.toISOString(),
			recurrence: { frequency: 'daily', interval: 1 },
			systemKey: DAILY_CHECKIN_KEY,
		});
		added++;
	}
	if (added > 0) {
		console.log(`[runner] Added daily check-in schedule event to ${added} member(s).`);
	}
}
