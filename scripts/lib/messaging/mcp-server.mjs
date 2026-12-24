#!/usr/bin/env node
/**
 * MCP server for TeamOS agent tools.
 *
 * Implements the Model Context Protocol over stdio (JSON-RPC 2.0) so that
 * agents (Claude CLI) can send/read messages, manage their todo list, and
 * maintain their schedule through the file-backed adapters. The messaging
 * tool contract matches teamos/docs/messages.md; the task tool contract
 * matches teamos/docs/tasks.md; the schedule tool contract matches
 * teamos/docs/schedule.md.
 *
 * Environment variables (all optional):
 *   TEAMOS_TEAM_DIR          — path to the team/ directory (default: <cwd>/team)
 *   TEAMOS_MEMBER_NAME       — default member identity when a tool call omits `member`
 *   TEAMOS_MESSAGING_ADAPTER — messaging adapter name (default: file)
 *   TEAMOS_TASKS_ADAPTER     — tasks adapter name     (default: file)
 *   TEAMOS_SCHEDULE_ADAPTER  — schedule adapter name  (default: file)
 *   TEAMOS_TRIGGERS_ADAPTER  — commit-triggers adapter name (default: file)
 *   TEAMOS_WATCHES_ADAPTER   — watches adapter name       (default: file)
 *
 * Every tool accepts an optional `member` argument identifying the team member
 * whose mailbox / todos / schedule / triggers / watches the call operates against. When
 * omitted, the server falls back to `TEAMOS_MEMBER_NAME`. The runner sets the
 * env var per cycle (and the dashboard per chat); when it is set, `member` may
 * only name that member, except that the clerk may work on other members'
 * lists. Interactive sessions without it act as any member by passing
 * `member`. No call may send as a human or system member. See checkIdentity().
 * In assign_todo and close_assigned_todo `member` is whose list the task is
 * on, so an interactive session says who it is with `as`. See resolveAsker().
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { loadConfig } from '../config.mjs';
import { CHART_KINDS, ITEM_STATUSES, PANEL_TYPES, readSentDashboard, readSentPanel } from '../dashboards/schema.mjs';
import * as dashboards from '../dashboards/store.mjs';
import { EFFORT_LEVELS } from '../effort.mjs';
import { FileScheduleAdapter } from '../schedule/file.mjs';
import { CLOSE_OUTCOMES, FileTasksAdapter } from '../tasks/file.mjs';
import { FileTriggersAdapter } from '../triggers/file.mjs';
import { FileWatchesAdapter } from '../watches/file.mjs';
import { FileMessagingAdapter } from './file.mjs';

// ─── Resolve adapters from env ─────────────────────────────────────────────────

const teamDir = process.env.TEAMOS_TEAM_DIR || join(process.cwd(), 'team');
const envMemberName = process.env.TEAMOS_MEMBER_NAME || null;

function resolveMember(args) {
	const name = (args && args.member) || envMemberName;
	if (!name) {
		throw {
			code: -32602,
			message:
				'Missing member identity: pass `member: "<name>"` in the tool call or set TEAMOS_MEMBER_NAME in the environment.',
		};
	}
	// The name becomes a path segment in every adapter (members/<name>/…,
	// .logs/<kind>/<name>.json) — reject anything that could walk out of it.
	if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
		throw { code: -32602, message: `Invalid member name: ${JSON.stringify(name)}` };
	}
	return name;
}

// The member whose cycle may work on other members' lists: it tidies their
// todos, events, triggers and watches. It still speaks only as itself.
const CROSS_MEMBER_AGENTS = new Set(['clerk']);
// Tools that speak for a member or change what reaches their mailbox. No
// agent may use these as anyone but itself.
const MAILBOX_TOOLS = new Set(['send_message', 'supersede_message', 'archive_message', 'unarchive_message']);
const SENDING_TOOLS = new Set(['send_message', 'supersede_message']);
// Tools whose `member` is whose list a task is on, not who is calling.
const ASKER_TOOLS = new Set(['assign_todo', 'close_assigned_todo']);
// A dashboard is how a member reports to the human, so only it writes one.
const DASHBOARD_WRITES = new Set(['set_dashboard', 'set_panel', 'remove_panel']);

/**
 * Members no agent may send as, lowercased, by type: human members (plus
 * "Nate" in case the manifest can't be read) and system members (machine
 * senders such as a production monitor, which only the host writes as).
 */
async function hostOnlyMembers() {
	const names = new Map([['nate', 'human']]);
	try {
		const manifest = JSON.parse(await readFile(join(teamDir, 'members.json'), 'utf-8'));
		for (const m of manifest.members ?? []) {
			if (m && (m.type === 'human' || m.type === 'system') && typeof m.name === 'string') {
				names.set(m.name.toLowerCase(), m.type);
			}
		}
	} catch {
		/* keep the fallback */
	}
	return names;
}

/**
 * Refuse a call that claims to be someone it isn't. This server only ever
 * runs inside an agent process, so:
 * - When the runner (cycle or dashboard chat) set TEAMOS_MEMBER_NAME, a
 *   `member` naming someone else is refused — except that the clerk may work
 *   on other members' lists (not their mailboxes or dashboards).
 * - Nobody sends as a human member (Nate) or a system member (Monitor)
 *   through it, set identity or not; humans write from the dashboard or by
 *   hand, and only the host writes as a system member.
 * Without TEAMOS_MEMBER_NAME (an interactive session) `member` is still
 * honoured, as before, for everything but sending as a human.
 */
async function checkIdentity(tool, args) {
	if (ASKER_TOOLS.has(tool)) return; // `member` is the other side: see resolveAsker()
	const claimed = args && args.member;
	if (envMemberName && claimed && claimed !== envMemberName) {
		if (!CROSS_MEMBER_AGENTS.has(envMemberName) || MAILBOX_TOOLS.has(tool) || DASHBOARD_WRITES.has(tool)) {
			throw {
				code: -32602,
				message: `You are ${envMemberName}; \`member: ${JSON.stringify(claimed)}\` is refused. Omit \`member\` to act as yourself.`,
			};
		}
	}
	if (SENDING_TOOLS.has(tool)) {
		const sender = claimed || envMemberName;
		const kind = sender && (await hostOnlyMembers()).get(String(sender).toLowerCase());
		if (kind === 'human') {
			throw { code: -32602, message: `Agents can't send as ${sender}, a human member. Send as yourself.` };
		}
		if (kind === 'system') {
			throw { code: -32602, message: `Agents can't send as ${sender}, a system member only the host writes as. Send as yourself.` };
		}
	}
}

/**
 * Who is calling assign_todo or close_assigned_todo, where `member` names the
 * other side. Assigning speaks for the caller, so the sending rules apply.
 */
async function resolveAsker(args) {
	if (envMemberName && args.as && args.as !== envMemberName) {
		throw { code: -32602, message: `You are ${envMemberName}; \`as: ${JSON.stringify(args.as)}\` is refused. Omit \`as\`.` };
	}
	const asker = envMemberName || args.as;
	if (!asker) {
		throw { code: -32602, message: 'Missing identity: pass `as: "<your member name>"`, or set TEAMOS_MEMBER_NAME in the environment. `member` is whose list the task is on.' };
	}
	const kind = (await hostOnlyMembers()).get(String(asker).toLowerCase());
	if (kind) throw { code: -32602, message: `Agents can't act as ${asker}, a ${kind} member. Assign as yourself.` };
	return asker;
}

const messagingAdapterName = process.env.TEAMOS_MESSAGING_ADAPTER || 'file';
const tasksAdapterName = process.env.TEAMOS_TASKS_ADAPTER || 'file';
const scheduleAdapterName = process.env.TEAMOS_SCHEDULE_ADAPTER || 'file';
const triggersAdapterName = process.env.TEAMOS_TRIGGERS_ADAPTER || 'file';
const watchesAdapterName = process.env.TEAMOS_WATCHES_ADAPTER || 'file';

// The triggers adapter runs `git` in the repo root. The team dir is always
// team/ under the repo, so repoRoot is its parent.
const repoRoot = join(teamDir, '..');

function makeMessagingAdapter(name) {
	switch (name) {
		case 'file':
			return new FileMessagingAdapter(teamDir);
		default:
			process.stderr.write(`[mcp-server] Unknown messaging adapter: ${name}\n`);
			process.exit(1);
	}
}

function makeTasksAdapter(name) {
	switch (name) {
		case 'file':
			return new FileTasksAdapter(teamDir, { messaging: adapter });
		default:
			process.stderr.write(`[mcp-server] Unknown tasks adapter: ${name}\n`);
			process.exit(1);
	}
}

function makeScheduleAdapter(name) {
	switch (name) {
		case 'file':
			return new FileScheduleAdapter(teamDir);
		default:
			process.stderr.write(`[mcp-server] Unknown schedule adapter: ${name}\n`);
			process.exit(1);
	}
}

function makeTriggersAdapter(name) {
	switch (name) {
		case 'file':
			return new FileTriggersAdapter(teamDir, repoRoot);
		default:
			process.stderr.write(`[mcp-server] Unknown triggers adapter: ${name}\n`);
			process.exit(1);
	}
}

// The probe registry is host-owned and lives in teamos.config.json — an agent
// can subscribe to a probe but can never define one.
const config = await loadConfig(repoRoot);

function makeWatchesAdapter(name) {
	switch (name) {
		case 'file':
			return new FileWatchesAdapter(teamDir, repoRoot, config.probes);
		default:
			process.stderr.write(`[mcp-server] Unknown watches adapter: ${name}\n`);
			process.exit(1);
	}
}

const adapter = makeMessagingAdapter(messagingAdapterName);
const tasks = makeTasksAdapter(tasksAdapterName);
const schedule = makeScheduleAdapter(scheduleAdapterName);
const triggers = makeTriggersAdapter(triggersAdapterName);
const watches = makeWatchesAdapter(watchesAdapterName);

// ─── Tool definitions ──────────────────────────────────────────────────────────

// Every tool's inputSchema is augmented with an optional `member` field at
// module load (see TOOLS below). The handler resolves the active member via
// resolveMember(args), falling back to TEAMOS_MEMBER_NAME when omitted, so
// tool definitions below stay focused on tool-specific arguments.
const MEMBER_PROP = {
	type: 'string',
	description: 'Member identity. Omit it: it defaults to you, and naming another member is refused (the clerk may name one for lists).',
};

// The effort of the cycle that handles an item — see effort.mjs for how it combines with the rest.
const EFFORT_DESCRIPTION =
	'Optional reasoning effort for the cycle that handles this item. Omit it to use your profile\'s effort. A cycle runs at the highest effort among the items it serves (an item without one counts as your profile\'s), so set it only when this item needs deeper or lighter work than usual.';
const EFFORT_PROP = { type: 'string', enum: EFFORT_LEVELS, description: EFFORT_DESCRIPTION };
const EFFORT_PATCH_PROP = {
	type: ['string', 'null'],
	enum: [...EFFORT_LEVELS, null],
	description: `${EFFORT_DESCRIPTION} Pass null to clear it.`,
};
// Work a lane can't do — see lane.mjs.
const MAIN_LOOP_PROP = {
	type: 'boolean',
	description:
		'Only the main loop can do this: set it when the work needs a browser, a test suite, a build or a dev server. A lane (a lighter runner beside the main loop) then leaves it alone. Leave it out otherwise.',
};
const MAIN_LOOP_PATCH_PROP = { type: 'boolean', description: `${MAIN_LOOP_PROP.description} Pass false to clear it.` };
const MESSAGE_EFFORT_PROP = {
	type: 'string',
	enum: EFFORT_LEVELS,
	description:
		'Human senders only (refused from an agent): the reasoning effort of the recipient cycle that handles this message.',
};

const ASK_PROP = {
	type: 'string',
	enum: ['fyi'],
	description:
		'Required when you start a new thread (no replyTo) with a human member in to/cc, or reply adding a human who was not on the parent; other replies need none. "fyi": no attention needed; it goes to their FYI digest, not their inbox. Send these sparingly. A question for a human is not a message: use assign_todo.',
};

const AS_PROP = {
	type: 'string',
	description: 'Your own member name. Omit it: it defaults to you. Only an interactive session with no fixed identity needs it.',
};

/**
 * Every panel prop, with its type. A prop left out of the schema reaches the
 * server as text, whatever the member meant, so a new one is added here too
 * (tools.test.mjs checks). `object` is there for a binding to a feed.
 */
const PANEL_PROP_SCHEMAS = (() => {
	const words = (description) => ({ type: ['string', 'object'], description });
	const list = (description) => ({ type: ['array', 'object'], description });
	const number = (description) => ({ type: ['number', 'object'], description });
	return {
		title: words('Shown above the panel'),
		note: words('A line under the title'),
		status: words(`${ITEM_STATUSES.join(', ')}; or { "$worst": ["feed", …] }`),
		badge: { type: ['string', 'number', 'object'], description: 'A count beside the title' },
		width: { type: 'string', enum: ['full', 'normal'] },
		feed: { type: 'string', description: 'A feed whose output supplies the props' },
		items: list('stats, meter, projects, list, timeline, links: the entries'),
		columns: list('table: the columns'),
		rows: list('table: the rows'),
		empty: words('list, table, timeline: what to say when there is nothing'),
		kind: { type: 'string', description: `chart: ${CHART_KINDS.join(', ')}` },
		series: list('chart: [{ "name", "values": [1, 2, …] }]'),
		x: list('chart: the labels along the bottom'),
		unit: words('meter, chart: e.g. "%"'),
		max: number('meter: the full value'),
		warnAt: number('meter: the value that turns it to watch'),
		troubleAt: number('meter: the value that turns it to trouble'),
		stage: words('project: a few words, e.g. "In review"'),
		summary: words('project: one or two plain sentences'),
		next: words('project: the next step'),
		refs: list('project: [{ "label", "url" }]'),
		text: words('markdown: the text'),
		feeds: { type: 'array', items: { type: 'string' }, description: 'custom: the feeds the component reads' },
		height: { type: 'number', description: 'custom: height in pixels' },
	};
})();

const BASE_TOOLS = [
	{
		name: 'send_message',
		description:
			'Send a message to one or more team members. Behaves like email: targets multiple parties, carries a subject, can reference a preceding message via replyTo. Cost scales with length × recipients — keep messages tight, especially on broad threads. Before composing to a recipient set you have already messaged this cycle, call list_sent({ to: [...] }) and prefer supersede_message to consolidate over stacking another message on the same topic. A message is discussion or news. If you need something from someone, use assign_todo instead. A new thread to a human member must carry ask: "fyi"; see teamos/docs/messages.md.',
		inputSchema: {
			type: 'object',
			properties: {
				to: { type: 'array', items: { type: 'string' }, description: 'Primary recipient member names' },
				subject: {
					type: 'string',
					description:
						'Thread subject (required on new threads; auto-derived as "Re: <parent>" for replies if omitted)',
				},
				body: { type: 'string', description: 'Message body (markdown)' },
				cc: { type: 'array', items: { type: 'string' }, description: "Optional cc'd member names" },
				replyTo: { type: 'string', description: 'Optional id of the message being replied to' },
				projectCode: { type: 'string', description: 'Optional project tag for filtering/grouping' },
				effort: MESSAGE_EFFORT_PROP,
				ask: ASK_PROP,
				resolves: {
					type: 'string',
					description:
						'Only for an old-style ask: "decide" message you sent (questions are tasks now; close those with close_assigned_todo) whose defaultBy has passed with no answer: this message says you applied the default and closes it.',
				},
			},
			required: ['to', 'body'],
		},
	},
	{
		name: 'supersede_message',
		description:
			'Send a new message that consolidates / replaces one or more earlier messages YOU sent. The consolidated message is delivered normally; each predecessor is marked supersededBy and silently removed from any recipient inbox where it had not yet been read. Recipients who already archived the predecessor keep it (audit trail preserved) and see the new message arrive separately. Use this when you have more to say to the same audience on the same topic — it is strictly better than sending an additional message. The new recipient set (to + cc) must cover every recipient any predecessor reached; to address a smaller audience send a regular message instead.',
		inputSchema: {
			type: 'object',
			properties: {
				supersedes: {
					type: 'array',
					items: { type: 'string' },
					description:
						'Ids of one or more prior messages you sent that this message replaces. All predecessors must be from you and not already superseded.',
				},
				to: {
					type: 'array',
					items: { type: 'string' },
					description: 'Primary recipient member names. Must cover every recipient any predecessor reached.',
				},
				body: {
					type: 'string',
					description:
						'Message body (markdown). Treat this as the standalone replacement — no need to repeat predecessor wording verbatim.',
				},
				subject: { type: 'string', description: 'Thread subject. If omitted, derived from the latest predecessor.' },
				cc: { type: 'array', items: { type: 'string' }, description: "Optional cc'd member names." },
				replyTo: {
					type: 'string',
					description:
						'Optional id of the message this thread replies to (carries through to the new message; usually omit).',
				},
				projectCode: { type: 'string', description: 'Optional project tag.' },
				effort: MESSAGE_EFFORT_PROP,
				ask: ASK_PROP,
			},
			required: ['supersedes', 'to', 'body'],
		},
	},
	{
		name: 'read_message',
		description:
			'Read a message by id from the master store. Returns the full message; when replyTo is set, the immediate parent is inlined as `parent` (one hop). To walk further back, call read_message again with parent.replyTo.',
		inputSchema: {
			type: 'object',
			properties: {
				id: { type: 'string', description: 'The message id' },
			},
			required: ['id'],
		},
	},
	{
		name: 'list_inbox',
		description: 'List summaries for every message in your inbox (newest first).',
		inputSchema: { type: 'object', properties: {} },
	},
	{
		name: 'list_sent',
		description:
			'List summaries for every message you have sent (newest first). Pass `to: [<member>, ...]` to filter to messages whose to+cc intersects that member set — use this before composing to recipients you have already messaged this cycle, so you can spot threads that should be consolidated via supersede_message instead of stacked.',
		inputSchema: {
			type: 'object',
			properties: {
				to: {
					type: 'array',
					items: { type: 'string' },
					description:
						'Optional recipient filter — only return sent messages whose to+cc includes at least one of these members.',
				},
			},
		},
	},
	{
		name: 'list_archives',
		description: 'List summaries for every message you have archived (newest first).',
		inputSchema: { type: 'object', properties: {} },
	},
	{
		name: 'archive_message',
		description:
			'Move a message from your inbox to your archives. Call this after you have fully handled a message. No-op if already archived; errors if the id is not in your inbox.',
		inputSchema: {
			type: 'object',
			properties: {
				id: { type: 'string', description: 'The message id to archive' },
			},
			required: ['id'],
		},
	},
	{
		name: 'unarchive_message',
		description: 'Inverse of archive_message — move a message from your archives back to your inbox.',
		inputSchema: {
			type: 'object',
			properties: {
				id: { type: 'string', description: 'The message id to unarchive' },
			},
			required: ['id'],
		},
	},
	{
		name: 'list_todos',
		description:
			'List every open todo on your list, priority order (pressing → later). Blocked items appear after actionable ones within each priority. The cycle prompt already includes your todos — call this when you want a fresh view after several mutations.',
		inputSchema: { type: 'object', properties: {} },
	},
	{
		name: 'add_todo',
		description:
			'Add a new todo to your list. Returns the allocated id. Pick the priority that matches how the runner should cycle you for this item: pressing / today / thisWeek / later. Mislabelling wastes your cycles.',
		inputSchema: {
			type: 'object',
			properties: {
				title: { type: 'string', description: 'One-line summary' },
				priority: {
					type: 'string',
					enum: ['pressing', 'today', 'thisWeek', 'later'],
					description: 'Scheduling priority',
				},
				description: { type: 'string', description: 'Longer body — rationale, acceptance criteria, links' },
				notes: { type: 'string', description: 'Free-form context, blockers, or progress' },
				projectCode: { type: 'string', description: 'Optional project tag' },
				status: { type: 'string', enum: ['blocked'], description: 'Rare — usually added unblocked and blocked later' },
				effort: EFFORT_PROP,
				mainLoop: MAIN_LOOP_PROP,
			},
			required: ['title', 'priority'],
		},
	},
	{
		name: 'update_todo',
		description:
			'Partial update of a todo. Only supplied fields change. On an item someone assigned to you (`from`) you may change priority, status, notes, effort and mainLoop, not what was asked. Use this to demote a priority, record progress in notes, or block/unblock an item. Pass status: "blocked" to mark blocked, status: null to clear it.',
		inputSchema: {
			type: 'object',
			properties: {
				id: { type: 'string', description: 'The todo id' },
				title: { type: 'string' },
				description: { type: 'string' },
				priority: { type: 'string', enum: ['pressing', 'today', 'thisWeek', 'later'] },
				notes: { type: 'string' },
				projectCode: { type: 'string' },
				status: { type: ['string', 'null'], enum: ['blocked', null], description: 'Set to "blocked" or null to clear' },
				effort: EFFORT_PATCH_PROP,
				mainLoop: MAIN_LOOP_PATCH_PROP,
			},
			required: ['id'],
		},
	},
	{
		name: 'complete_todo',
		description:
			'Remove a todo from your list — there is no "done" state. History belongs in state.md or commit messages. An item with `from` was assigned to you: pass `answer`, which is sent to them as a message before the item is removed, so don\'t also send one. Errors if the id is not on your list.',
		inputSchema: {
			type: 'object',
			properties: {
				id: { type: 'string', description: 'The todo id to complete' },
				answer: {
					type: 'string',
					description: 'Required when the item has `from`: what you did, decided or found (markdown). "No, because …" is an answer. Ignored on your own items.',
				},
			},
			required: ['id'],
		},
	},
	{
		name: 'assign_todo',
		description:
			"Put a task on another member's list, when you need something from them: a decision, an answer, a piece of work. Their answer comes back to you as a message. Ask one thing per task, and make it stand on its own: what this is, where it lives (ticket path, file, message id, commit), what has happened so far, why it matters now, and the options. A task for a human member also needs `default` and `defaultBy`, so nobody waits on them for ever. Returns the id.",
		inputSchema: {
			type: 'object',
			properties: {
				member: { type: 'string', description: 'Whose list it goes on' },
				as: AS_PROP,
				title: { type: 'string', description: 'What you need, on one line that makes sense by itself in a list' },
				priority: {
					type: 'string',
					enum: ['pressing', 'today', 'thisWeek', 'later'],
					description: 'How soon they should get to it. For an agent this is what wakes them.',
				},
				description: {
					type: 'string',
					description: 'Everything they need to do or decide it (markdown). Required unless `messageId` points at a message that says it.',
				},
				messageId: { type: 'string', description: 'Id of a message that explains it. Their reply in that thread also closes the task.' },
				default: {
					type: 'string',
					description: 'Required for a human member: one line saying what you will do if they do not answer.',
				},
				defaultBy: {
					type: 'string',
					description:
						'Required for a human member: ISO date (e.g. "2026-11-20") after which you go ahead with the default if there is no answer. A bare date runs to the end of that day, UTC. You are woken once it passes.',
				},
				urgent: {
					type: 'boolean',
					description:
						"Human members only: pages their phone. Set it only when the fix needs something only they can do or approve AND waiting until they next look at their tasks would cause real harm (outage, money, security, data loss, launch-day breakage). Otherwise leave it out.",
				},
				projectCode: { type: 'string', description: 'Optional project tag' },
				mainLoop: MAIN_LOOP_PROP,
			},
			required: ['member', 'title', 'priority'],
		},
	},
	{
		name: 'list_assigned_todos',
		description:
			"List the open tasks you have put on other members' lists, overdue first. `overdue: true` means `defaultBy` has passed: do the default, then close_assigned_todo. The cycle prompt already includes these.",
		inputSchema: { type: 'object', properties: {} },
	},
	{
		name: 'close_assigned_todo',
		description:
			'Close a task you put on another member\'s list. "answered": they answered somewhere else, such as in a chat with you. "default-applied": defaultBy passed with no answer and you did the default; `note` says what you did and goes to them as an FYI. "withdrawn": you no longer need it; a `note` saying why goes to them.',
		inputSchema: {
			type: 'object',
			properties: {
				member: { type: 'string', description: 'Whose list it is on' },
				as: AS_PROP,
				id: { type: 'string', description: 'The todo id' },
				outcome: { type: 'string', enum: CLOSE_OUTCOMES },
				note: { type: 'string', description: 'What you did, or why it no longer matters. Required for default-applied.' },
			},
			required: ['member', 'id', 'outcome'],
		},
	},
	{
		name: 'list_events',
		description:
			'List every event on your schedule (sorted by time ascending). Each entry includes an `isDue` flag so you can see at a glance what is firing this cycle. The cycle prompt already includes your due and upcoming events — call this when you want a fresh view after several mutations.',
		inputSchema: { type: 'object', properties: {} },
	},
	{
		name: 'add_event',
		description:
			'Add a new event to your schedule. For recurring events, `time` is the first occurrence — the runner handles advancement automatically; never bump `time` yourself. Returns the allocated id.',
		inputSchema: {
			type: 'object',
			properties: {
				title: { type: 'string', description: 'One-line summary' },
				time: { type: 'string', description: 'ISO-8601 timestamp of the first occurrence' },
				description: { type: 'string', description: 'Longer body — what to do when this fires, links to rules, etc.' },
				recurrence: {
					type: 'object',
					description: 'Optional recurrence descriptor. Absent means one-time.',
					properties: {
						frequency: { type: 'string', enum: ['daily', 'weekly', 'monthly'] },
						interval: { type: 'integer', minimum: 1, description: 'Every N days/weeks/months' },
						endDate: { type: 'string', description: 'Optional ISO-8601 cutoff; the event is removed after this point' },
					},
					required: ['frequency', 'interval'],
				},
				projectCode: { type: 'string', description: 'Optional project tag for filtering/grouping' },
				effort: EFFORT_PROP,
				onTime: {
					type: 'boolean',
					description:
						'Run you next once this is due, ahead of every member waiting, instead of when your turn comes (which can be hours later). Only for a step a late start would spoil: a release window, a measurement tied to a deploy. Leave it out otherwise: each use puts everyone else back.',
				},
				mainLoop: MAIN_LOOP_PROP,
			},
			required: ['title', 'time'],
		},
	},
	{
		name: 'update_event',
		description:
			'Partial update of an event. Only supplied fields change. Setting `recurrence` to null converts a recurring event into a one-time event at its current `time`. Passing a new `time` resets the next occurrence; for recurring events the adapter continues to advance from the new anchor.',
		inputSchema: {
			type: 'object',
			properties: {
				id: { type: 'string', description: 'The event id' },
				title: { type: 'string' },
				description: { type: 'string' },
				time: { type: 'string', description: 'ISO-8601 timestamp' },
				recurrence: {
					description: 'Recurrence descriptor, or null to clear.',
					oneOf: [
						{ type: 'null' },
						{
							type: 'object',
							properties: {
								frequency: { type: 'string', enum: ['daily', 'weekly', 'monthly'] },
								interval: { type: 'integer', minimum: 1 },
								endDate: { type: 'string' },
							},
							required: ['frequency', 'interval'],
						},
					],
				},
				projectCode: { type: 'string' },
				effort: EFFORT_PATCH_PROP,
				onTime: { type: 'boolean', description: 'Mark the event to run on time (see add_event), or false to clear the mark.' },
				mainLoop: MAIN_LOOP_PATCH_PROP,
			},
			required: ['id'],
		},
	},
	{
		name: 'remove_event',
		description:
			'Delete an event entirely, including cancelling all future occurrences of a recurring event. Use this only for cancellations or truly unneeded events — for one-time events that have fired, the runner removes them automatically.',
		inputSchema: {
			type: 'object',
			properties: {
				id: { type: 'string', description: 'The event id to remove' },
			},
			required: ['id'],
		},
	},
	{
		name: 'list_triggers',
		description:
			'List every commit trigger on your subscription list. Each trigger causes new git commits matching its filters to wake you at the declared priority for review. The cycle prompt already lists any commits that fired — call this to audit your subscriptions.',
		inputSchema: { type: 'object', properties: {} },
	},
	{
		name: 'add_trigger',
		description:
			'Subscribe yourself to new commits in the host repo that match these filters. Use this for code reviews, security sweeps, or watching areas of the codebase you own. Every field other than priority is a filter — a commit must satisfy ALL provided filters to match. Commits authored by you are skipped by default (override by setting explicit `author` or explicit empty `authorNot`).',
		inputSchema: {
			type: 'object',
			properties: {
				priority: {
					type: 'string',
					enum: ['pressing', 'today', 'thisWeek', 'later'],
					description: 'Priority at which a matching commit wakes you',
				},
				reason: {
					type: 'string',
					description: 'Short note on why you created this trigger (appears when you list_triggers).',
				},
				paths: {
					type: 'array',
					items: { type: 'string' },
					description:
						'Glob patterns (`**`, `*`, `?`); match if the commit touches any file matching any glob. Omit to match any path.',
				},
				author: { type: 'string', description: 'Only match commits whose author name or email equals this.' },
				authorNot: {
					type: 'string',
					description: 'Skip commits by this author name or email. Defaults to yourself; set explicitly to override.',
				},
				messageMatches: {
					type: 'string',
					description: 'JS regex tested against the commit subject (first line of the message).',
				},
				effort: EFFORT_PROP,
			},
			required: ['priority'],
		},
	},
	{
		name: 'update_trigger',
		description:
			'Partial update of a trigger by id. Only supplied fields change. Pass null for an optional field to clear it.',
		inputSchema: {
			type: 'object',
			properties: {
				id: { type: 'string', description: 'The trigger id' },
				priority: { type: 'string', enum: ['pressing', 'today', 'thisWeek', 'later'] },
				reason: { type: ['string', 'null'] },
				paths: { type: ['array', 'null'], items: { type: 'string' } },
				author: { type: ['string', 'null'] },
				authorNot: { type: ['string', 'null'] },
				messageMatches: { type: ['string', 'null'] },
				effort: EFFORT_PATCH_PROP,
			},
			required: ['id'],
		},
	},
	{
		name: 'remove_trigger',
		description: 'Unsubscribe by removing a trigger entirely.',
		inputSchema: {
			type: 'object',
			properties: {
				id: { type: 'string', description: 'The trigger id to remove' },
			},
			required: ['id'],
		},
	},
	{
		name: 'clear_trigger_matches',
		description:
			'Mark commit-trigger matches as handled so they stop reappearing in your cycle prompt. A match is durable — it keeps showing every cycle until you clear it, independent of whether you acted on it, the same as an unarchived inbox message. Pass `triggerId` to clear everything currently pending for that trigger (the usual case: you just finished reviewing its whole fired batch); pass `hashes` to clear specific commits outright, for every trigger that matched them; pass both to clear only that trigger\'s reference on those specific commits.',
		inputSchema: {
			type: 'object',
			properties: {
				triggerId: { type: 'string', description: 'Clear this trigger\'s share of its matches.' },
				hashes: {
					type: 'array',
					items: { type: 'string' },
					description: 'Clear these specific commit hashes (full or short). Combine with triggerId to scope to just that trigger.',
				},
			},
		},
	},
	{
		name: 'list_watches',
		description:
			'List every watch on your subscription list, each with the probe it references and its current acknowledged state. A watch wakes you when a named host-side probe CHANGES result — not while the condition merely stays true. The cycle prompt already lists any watch that fired; call this to audit your subscriptions and to see which probes are registered.',
		inputSchema: { type: 'object', properties: {} },
	},
	{
		name: 'add_watch',
		description:
			'Subscribe yourself to a named probe registered by the humans in teamos.config.json. Use this for host-side conditions no message, todo, event or commit reports — a runner that exited, a queue that drained, a mount that went away. You cannot supply a command: pass a probe name (an unknown name is an error) plus any parameters that probe declares. You are woken on TRANSITION, so a condition that stays true costs you exactly one cycle.',
		inputSchema: {
			type: 'object',
			properties: {
				probe: { type: 'string', description: 'Name of a probe registered under `probes` in teamos.config.json' },
				priority: {
					type: 'string',
					enum: ['pressing', 'today', 'thisWeek', 'later'],
					description: 'Priority at which a transition wakes you',
				},
				fires: {
					type: 'string',
					enum: ['nonEmptyOutput', 'exitCode', 'outputChanged'],
					description:
						'Hit semantics. nonEmptyOutput (default): the probe printed something. exitCode: the probe exited with `exitCode`. outputChanged: any change in the probe output is a transition.',
				},
				exitCode: { type: 'integer', description: 'The exit code that counts as a hit (with fires: "exitCode").' },
				params: {
					type: 'object',
					description: 'Parameters the probe declares, as simple strings. Unknown or missing parameters are an error.',
					additionalProperties: { type: 'string' },
				},
				reason: {
					type: 'string',
					description: 'Short note on why you created this watch (appears when you list_watches).',
				},
				cooldownMinutes: {
					type: 'number',
					description: 'Minimum minutes between wakes from this watch (default 15). Keeps a flapping probe from spamming you.',
				},
				effort: EFFORT_PROP,
			},
			required: ['probe', 'priority'],
		},
	},
	{
		name: 'remove_watch',
		description: 'Unsubscribe by removing a watch entirely. Its observation state is discarded with it.',
		inputSchema: {
			type: 'object',
			properties: {
				id: { type: 'string', description: 'The watch id to remove' },
			},
			required: ['id'],
		},
	},
	// ─── Dashboard ───
	{
		name: 'get_dashboard',
		description:
			'Your dashboard as written: headline, status, layout, every panel, the feeds and components you have, and `problems` (anything that would show as an error). Runs no feeds.',
		inputSchema: { type: 'object', properties: {} },
	},
	{
		name: 'set_dashboard',
		description: 'Change the headline, status or layout of your dashboard. What you leave out stays as it is; null clears it.',
		inputSchema: {
			type: 'object',
			properties: {
				headline: { description: 'One line: how things stand. Text, or a binding to a feed.' },
				status: {
					description:
						'"ok", "watch" or "trouble"; or { "$worst": ["feed", …] } to follow the worst `status` among those feeds.',
				},
				layout: {
					type: ['array', 'null'],
					description: 'Sections in order: [{ "title"?, "columns"?: 1-4, "panels": ["panel-id", …] }]. Replaces the whole layout.',
				},
			},
		},
	},
	{
		name: 'set_panel',
		description:
			'Add a panel to your dashboard, or replace the one with this id. Everything beside `id` is the panel itself, with the props of its `type`: see teamos/docs/dashboards.md. A prop that takes a list, number or status may be a binding to a feed instead: { "$feed": "name", "path"?: "a.b", "map"?: {…} }. A new id joins the last section. Checked before it is saved; a refusal says what to fix.',
		inputSchema: {
			type: 'object',
			properties: {
				id: { type: 'string', description: 'Lowercase letters, digits and "-", e.g. "editor-launch"' },
				type: {
					type: 'string',
					description: `One of ${Object.keys(PANEL_TYPES).join(', ')}, or "custom:<component>"`,
				},
				...PANEL_PROP_SCHEMAS,
			},
			required: ['id', 'type'],
			additionalProperties: true,
		},
	},
	{
		name: 'remove_panel',
		description: 'Remove a panel from your dashboard, and its place in the layout.',
		inputSchema: {
			type: 'object',
			properties: { id: { type: 'string', description: 'The panel id to remove' } },
			required: ['id'],
		},
	},
];

// Inject the optional `member` field into every tool's input schema. Kept out
// of the per-tool definitions so the schemas above stay legible.
const TOOLS = BASE_TOOLS.map((tool) => ({
	...tool,
	inputSchema: {
		...tool.inputSchema,
		properties: { member: MEMBER_PROP, ...(tool.inputSchema.properties || {}) },
	},
}));

// ─── Tool handlers ─────────────────────────────────────────────────────────────

function textResult(payload) {
	const text = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2);
	return { content: [{ type: 'text', text }] };
}

async function handleToolCall(name, args) {
	await checkIdentity(name, args);
	switch (name) {
		case 'send_message': {
			// default, defaultBy and urgent are task fields now; passed on so the refusal says so.
			const { to, subject, body, cc, replyTo, projectCode, effort, ask, defaultBy, resolves, urgent } = args;
			const { id, sentAt } = await adapter.sendMessage({
				from: resolveMember(args),
				to,
				cc,
				subject,
				body,
				replyTo,
				projectCode,
				effort,
				ask,
				default: args.default,
				defaultBy,
				resolves,
				urgent,
			});
			return textResult({ id, sentAt, to, cc: cc ?? [] });
		}

		case 'supersede_message': {
			const { supersedes, to, subject, body, cc, replyTo, projectCode, effort, ask, defaultBy, urgent } = args;
			const result = await adapter.supersedeMessage({
				from: resolveMember(args),
				supersedes,
				to,
				cc,
				subject,
				body,
				replyTo,
				projectCode,
				effort,
				ask,
				default: args.default,
				defaultBy,
				urgent,
			});
			return textResult(result);
		}

		case 'read_message': {
			const { id } = args;
			const msg = await adapter.readMessage(id, { inlineParent: true });
			return textResult(msg);
		}

		case 'list_inbox':
			return textResult(await adapter.listInbox(resolveMember(args)));

		case 'list_sent':
			return textResult(await adapter.listSent(resolveMember(args), { to: args.to }));

		case 'list_archives':
			return textResult(await adapter.listArchives(resolveMember(args)));

		case 'archive_message': {
			const { id } = args;
			await adapter.archiveMessage(resolveMember(args), id);
			return textResult(`Archived ${id}`);
		}

		case 'unarchive_message': {
			const { id } = args;
			await adapter.unarchiveMessage(resolveMember(args), id);
			return textResult(`Unarchived ${id}`);
		}

		case 'list_todos':
			return textResult(await tasks.listTodos(resolveMember(args)));

		case 'add_todo': {
			const { title, priority, description, notes, projectCode, status, effort, mainLoop } = args;
			const { id } = await tasks.addTodo(resolveMember(args), {
				title,
				priority,
				description,
				notes,
				projectCode,
				status,
				effort,
				mainLoop,
			});
			return textResult({ id });
		}

		case 'update_todo': {
			const { id, member: _m, ...patch } = args;
			await tasks.updateTodo(resolveMember(args), id, patch);
			return textResult(`Updated ${id}`);
		}

		case 'complete_todo': {
			const { id, answer } = args;
			const member = resolveMember(args);
			// Answering speaks for the list's owner: not the clerk's to do, nor an agent's as a human.
			const isHostOnly = (await hostOnlyMembers()).has(member.toLowerCase());
			const by = isHostOnly ? 'an agent' : (envMemberName ?? member);
			const { messageId } = await tasks.completeTodo(member, id, { answer, by });
			return textResult(messageId ? `Completed ${id}; the answer was sent as ${messageId}` : `Completed ${id}`);
		}

		case 'assign_todo': {
			const { member, title, priority, description, messageId, defaultBy, urgent, projectCode, mainLoop } = args;
			const { id } = await tasks.assignTodo(await resolveAsker(args), {
				member,
				title,
				priority,
				description,
				messageId,
				default: args.default,
				defaultBy,
				urgent,
				projectCode,
				mainLoop,
			});
			return textResult({ id, member });
		}

		case 'list_assigned_todos':
			return textResult(await tasks.listAssignedTodos(resolveMember(args)));

		case 'close_assigned_todo': {
			const { member, id, outcome, note } = args;
			const { messageId } = await tasks.closeAssignedTodo(await resolveAsker(args), { member, id, outcome, note });
			return textResult(messageId ? `Closed ${id} (${outcome}); ${member} was told in ${messageId}` : `Closed ${id} (${outcome})`);
		}

		case 'list_events':
			return textResult(await schedule.listEvents(resolveMember(args)));

		case 'add_event': {
			const { title, time, description, recurrence, projectCode, effort, onTime, mainLoop } = args;
			const { id } = await schedule.addEvent(resolveMember(args), {
				title,
				time,
				description,
				recurrence,
				projectCode,
				effort,
				onTime,
				mainLoop,
			});
			return textResult({ id });
		}

		case 'update_event': {
			const { id, member: _m, ...patch } = args;
			await schedule.updateEvent(resolveMember(args), id, patch);
			return textResult(`Updated ${id}`);
		}

		case 'remove_event': {
			const { id } = args;
			await schedule.removeEvent(resolveMember(args), id);
			return textResult(`Removed ${id}`);
		}

		case 'list_triggers':
			return textResult(await triggers.listTriggers(resolveMember(args)));

		case 'add_trigger': {
			const { priority, reason, paths, author, authorNot, messageMatches, effort } = args;
			const { id } = await triggers.addTrigger(resolveMember(args), {
				priority,
				reason,
				paths,
				author,
				authorNot,
				messageMatches,
				effort,
			});
			return textResult({ id });
		}

		case 'update_trigger': {
			const { id, member: _m, ...patch } = args;
			await triggers.updateTrigger(resolveMember(args), id, patch);
			return textResult(`Updated ${id}`);
		}

		case 'clear_trigger_matches': {
			const { triggerId, hashes } = args;
			const result = await triggers.clearMatches(resolveMember(args), { triggerId, hashes });
			return textResult(result);
		}

		case 'remove_trigger': {
			const { id } = args;
			await triggers.removeTrigger(resolveMember(args), id);
			return textResult(`Removed ${id}`);
		}

		case 'list_watches':
			return textResult({
				watches: await watches.listWatches(resolveMember(args)),
				registeredProbes: watches.listProbes(),
			});

		case 'add_watch': {
			const { probe, priority, fires, exitCode, params, reason, cooldownMinutes, effort } = args;
			const { id } = await watches.addWatch(resolveMember(args), {
				probe,
				priority,
				fires,
				exitCode,
				params,
				reason,
				cooldownMinutes,
				effort,
			});
			return textResult({ id });
		}

		case 'remove_watch': {
			const { id } = args;
			await watches.removeWatch(resolveMember(args), id);
			return textResult(`Removed ${id}`);
		}

		case 'get_dashboard':
			return textResult(await dashboards.getDashboard(teamDir, resolveMember(args)));
		case 'set_dashboard': {
			const { missing } = await dashboards.setDashboard(teamDir, resolveMember(args), readSentDashboard(args));
			return textResult(
				missing.length > 0 ? `Saved. The layout names panels that don't exist yet: ${missing.join(', ')}` : 'Saved',
			);
		}
		case 'set_panel': {
			const { member: _member, ...panel } = args;
			const { added } = await dashboards.setPanel(teamDir, resolveMember(args), { ...readSentPanel(panel), id: panel.id });
			return textResult(`${added ? 'Added' : 'Replaced'} panel ${panel.id}`);
		}
		case 'remove_panel': {
			await dashboards.removePanel(teamDir, resolveMember(args), args);
			return textResult(`Removed panel ${args.id}`);
		}

		default:
			throw { code: -32601, message: `Unknown tool: ${name}` };
	}
}

// ─── JSON-RPC / MCP protocol ──────────────────────────────────────────────────

function sendResponse(id, result) {
	process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
}

function sendError(id, code, message) {
	process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })}\n`);
}

async function handleMessage(message) {
	const { id, method, params } = message;

	switch (method) {
		case 'initialize':
			sendResponse(id, {
				protocolVersion: '2024-11-05',
				capabilities: { tools: {} },
				serverInfo: { name: 'teamos-tools', version: '2.4.0' },
			});
			break;

		case 'notifications/initialized':
			break;

		case 'tools/list':
			sendResponse(id, { tools: TOOLS });
			break;

		case 'tools/call': {
			const { name, arguments: args } = params;
			try {
				const result = await handleToolCall(name, args || {});
				sendResponse(id, result);
			} catch (err) {
				if (typeof err.code === 'number') {
					sendError(id, err.code, err.message);
				} else {
					sendResponse(id, {
						content: [{ type: 'text', text: `Error: ${err.message}` }],
						isError: true,
					});
				}
			}
			break;
		}

		case 'ping':
			sendResponse(id, {});
			break;

		default:
			if (id != null) sendError(id, -32601, `Method not found: ${method}`);
			break;
	}
}

// ─── Stdio transport ───────────────────────────────────────────────────────────

const rl = createInterface({ input: process.stdin, terminal: false });

rl.on('line', async (line) => {
	if (!line.trim()) return;
	try {
		const message = JSON.parse(line);
		await handleMessage(message);
	} catch (err) {
		process.stderr.write(`[mcp-server] Parse error: ${err.message}\n`);
		sendError(null, -32700, 'Parse error');
	}
});

rl.on('close', () => {
	process.exit(0);
});

process.stderr.write(
	`[mcp-server] Started (default member=${envMemberName ?? '<unset — supply `member` in tool calls>'})\n`,
);
