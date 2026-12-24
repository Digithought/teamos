import { appendFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentSupportsResume, agentTakesNotes, runAgent } from './agents/index.mjs';
import { checkStop, claimMember, MAIN, otherRunners, splitBusy, waitWhilePaused } from './claims.mjs';
import { checkLink, lanePromptLines, leavesMarked, noteLaneRun } from './lane.mjs';
import { buildCleanupPrompt, leftoversSince, readClaims, snapshotDirty, withoutClaimed } from './leftovers.mjs';
import { procId } from './lock.mjs';
import { acknowledgeMemos, buildMemosSection } from './memos.mjs';
import { closeRun, openRun } from './notes/store.mjs';
import { PRIORITY_ORDER, normalizeVruntimes, pickNextPriority, rotateAfter } from './scheduler.mjs';
import {
	buildLogPath,
	buildToolsPromptSection,
	formatTimestamp,
	readTextOrEmpty,
} from './util.mjs';
import { CC_PRIORITY, getMembersWithWork, inboxPriority, memberHasWork, resolveCycleSettings } from './work-detection.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const TEAMOS_ROOT = join(__dirname, '..', '..');

const MAX_RUN_MS = 60 * 60 * 1000; // 1 hour hard stop (single-run mode only)
const BACKOFF_INITIAL_MS = 30 * 1000; // 30 seconds after first failure
const BACKOFF_MAX_MS = 30 * 60 * 1000; // cap at 30 minutes

// state.md is pasted into every cycle's prompt and re-read by every tool call that cycle — see
// agent-rules/cycle.md § Guidelines. 16 KiB, matching the "16 KB" the rules and self-assessment
// both quote.
export const STATE_BUDGET_BYTES = 16 * 1024;

// ─── Prompt building ───────────────────────────────────────────────────────────

function formatRecipients(to, cc) {
	const parts = [`To: ${(to ?? []).join(', ') || '(none)'}`];
	if (cc?.length) parts.push(`Cc: ${cc.join(', ')}`);
	return parts.join('  ');
}

export function renderMessage(msg, { heading, headingLevel = '###' }) {
	const lines = [];
	lines.push(`${headingLevel} ${heading}`);
	lines.push('');
	lines.push(`**Id:** ${msg.id}`);
	lines.push(`**From:** ${msg.from}`);
	lines.push(formatRecipients(msg.to, msg.cc));
	lines.push(`**Subject:** ${msg.subject || '(no subject)'}`);
	lines.push(`**Sent:** ${msg.sentAt}`);
	if (msg.projectCode) lines.push(`**Project:** ${msg.projectCode}`);
	if (msg.replyTo) lines.push(`**In reply to:** ${msg.replyTo}`);
	if (msg.effort) lines.push(`**Effort:** ${msg.effort}`);
	lines.push('');
	lines.push(msg.body || '');
	return lines;
}

/**
 * A one-line warning for the cycle prompt when `state.md` is over `STATE_BUDGET_BYTES`, or null
 * when it's within budget. Surfaced in the prompt itself (not just the weekly self-assessment)
 * so a member catches the drift the cycle it happens, rather than carrying it for up to a week.
 */
export function stateBudgetWarning(sizeBytes) {
	if (sizeBytes <= STATE_BUDGET_BYTES) return null;
	const kb = (sizeBytes / 1024).toFixed(1);
	const budgetKb = STATE_BUDGET_BYTES / 1024;
	return `⚠ **state.md is ${kb} KB, over the ${budgetKb} KB budget** (agent-rules/cycle.md § Guidelines). Roll it up this cycle: archive the current file verbatim to \`archives/state-history/<YYYY-MM-DD>-pre-rollup.md\`, then rewrite \`state.md\` under budget — move permanent directives and lessons to your profile's \`## Standing notes\` (agent-rules/self-assessment.md § 2), reusable detail into \`team/docs/<topic>/\` (updating that folder's \`index.md\` and the top-level \`team/docs/index.md\`) rather than dropping it, and only finished narrative into the archive.`;
}

export async function buildInboxSection(member, messagingAdapter) {
	const summaries = await messagingAdapter.listInbox(member);
	if (summaries.length === 0) {
		return ['', '## Inbox', '', 'No pending messages.', ''];
	}

	// To-addressed mail first; mail that only Cc's the member follows at CC_PRIORITY.
	const direct = summaries.filter((s) => inboxPriority(s, member) !== CC_PRIORITY);
	const ccOnly = summaries.filter((s) => inboxPriority(s, member) === CC_PRIORITY);

	const out = ['', `## Inbox (${summaries.length})`, ''];
	await pushMessages(out, direct, messagingAdapter);
	if (ccOnly.length > 0) {
		out.push(
			`**Cc'd to you (${ccOnly.length})** — priority \`${CC_PRIORITY}\`: for awareness. Handle after To-addressed mail; act only where you are the right one to.`,
			'',
		);
		await pushMessages(out, ccOnly, messagingAdapter);
	}
	return out;
}

async function pushMessages(out, summaries, messagingAdapter) {
	for (const summary of summaries) {
		const msg = await messagingAdapter.readMessage(summary.id, { inlineParent: true }).catch(() => null);
		if (!msg) continue;

		out.push(...renderMessage(msg, { heading: msg.subject || summary.subject || '(no subject)' }));

		if (msg.parent) {
			out.push('');
			out.push('<details><summary>Previous message in thread</summary>');
			out.push('');
			out.push(...renderMessage(msg.parent, { heading: msg.parent.subject || '(no subject)', headingLevel: '####' }));
			out.push('');
			out.push('</details>');
		}
		out.push('', '---', '');
	}
}

/** `forOwner: false` is for showing it to someone else: how to finish it is the owner's business. */
export function formatTodoForPrompt(item, { forOwner = true } = {}) {
	const parts = [];
	parts.push(
		`- [${item.priority}]${item.status === 'blocked' ? ' [BLOCKED]' : ''}${item.mainLoop ? ' [main loop]' : ''} ${item.title}  \`(id: ${item.id})\``,
	);
	if (item.description) parts.push(`    ${item.description.replace(/\n/g, '\n    ')}`);
	if (item.from) {
		parts.push(
			`    assigned by ${item.from}${forOwner ? ': finish it with `complete_todo` and an `answer`, which is sent to them' : ''}`,
		);
	}
	if (item.messageId) parts.push(`    message: ${item.messageId}`);
	if (item.default) parts.push(`    with no answer by ${item.defaultBy}: ${item.default}`);
	if (item.projectCode) parts.push(`    project: ${item.projectCode}`);
	if (item.effort) parts.push(`    effort: ${item.effort}`);
	if (item.notes) parts.push(`    notes: ${item.notes.replace(/\n/g, '\n    ')}`);
	return parts.join('\n');
}

/** What a lane's cycle shows of items marked `mainLoop`: that they exist, and no more. */
function leftForMainLoop(items) {
	if (items.length === 0) return '';
	const list = items.map((i) => `${i.title}  \`(id: ${i.id})\``).join('\n- ');
	return `\n\nLeft for the main loop, which will do them. Not for this cycle:\n- ${list}`;
}

/** In a `lane`, unless a heavy one, items marked `mainLoop` are only named, unless blocked: anyone may unblock one. */
export async function buildTodoSection(member, tasksAdapter, { lane } = {}) {
	if (!tasksAdapter) return '_(tasks adapter unavailable)_';
	let items;
	try {
		items = await tasksAdapter.listTodos(member);
	} catch (err) {
		return `_Your todo list could not be read, so there may be work here that isn't shown: ${err.message}_`;
	}
	if (items.length === 0) return '_No open todos._';
	const left = leavesMarked(lane) ? items.filter((i) => i.mainLoop === true && i.status !== 'blocked') : [];
	const mine = items.filter((i) => !left.includes(i));
	return `${mine.length === 0 ? '_No open todos for this lane._' : mine.map(formatTodoForPrompt).join('\n')}${leftForMainLoop(left)}`;
}

function formatWaitingForPrompt(item) {
	const parts = [`- ${item.overdue ? '**OVERDUE** ' : ''}${item.member}: ${item.title}  \`(id: ${item.id})\``];
	if (item.messageId) parts.push(`    message: ${item.messageId}`);
	if (item.default) parts.push(`    default${item.overdue ? '' : ` after ${item.defaultBy}`}: ${item.default}`);
	if (item.overdue) {
		parts.push(
			`    ${item.defaultBy} passed with no answer. ${item.default ? 'Do the default now' : 'It names no default, so decide it yourself'}, then \`close_assigned_todo({ member: "${item.member}", id: "${item.id}", outcome: "default-applied", note: "<what you did>" })\`.`,
		);
	}
	return parts.join('\n');
}

/** What the member has asked of others and not had back. Null when there is nothing. */
export async function buildWaitingSection(member, tasksAdapter) {
	const items = (await tasksAdapter?.listAssignedTodos?.(member).catch(() => [])) ?? [];
	if (items.length === 0) return null;
	return items.map(formatWaitingForPrompt).join('\n');
}

/** The section as prompt lines, shared by cycles and chats. */
export function waitingLines(text) {
	if (!text) return [];
	return ['', '## Waiting on Others', '', "Tasks you put on other members' lists. An answer arrives in your inbox and closes its task.", '', text];
}

function formatEventForPrompt(event) {
	const parts = [];
	const rec = event.recurrence
		? ` (${event.recurrence.frequency} ×${event.recurrence.interval}${event.recurrence.endDate ? `, until ${event.recurrence.endDate}` : ''})`
		: '';
	const marks = `${event.onTime ? ' [on time]' : ''}${event.mainLoop ? ' [main loop]' : ''}`;
	parts.push(`- **${event.title || '(untitled)'}** — ${event.time}${rec}${marks}  \`(id: ${event.id})\``);
	if (event.description) parts.push(`    ${event.description.replace(/\n/g, '\n    ')}`);
	if (event.projectCode) parts.push(`    project: ${event.projectCode}`);
	if (event.effort) parts.push(`    effort: ${event.effort}`);
	return parts.join('\n');
}

/** In a `lane`, unless a heavy one, due events marked `mainLoop` are only named. */
export async function buildScheduleSections(member, scheduleAdapter, { lane } = {}) {
	if (!scheduleAdapter) {
		return {
			due: '_(schedule adapter unavailable)_',
			upcoming: '_(schedule adapter unavailable)_',
		};
	}
	const events = await scheduleAdapter.listEvents(member).catch(() => []);
	const left = leavesMarked(lane) ? events.filter((e) => e.isDue && e.mainLoop) : [];
	const due = events.filter((e) => e.isDue && !left.includes(e));
	const upcoming = events.filter((e) => !e.isDue);
	return {
		due: `${due.length === 0 ? '_No events due this cycle._' : due.map(formatEventForPrompt).join('\n')}${leftForMainLoop(left)}`,
		upcoming: upcoming.length === 0 ? '_No upcoming events._' : upcoming.map(formatEventForPrompt).join('\n'),
	};
}

function formatCommitMatchForPrompt(match) {
	const lines = [];
	lines.push(`- \`${match.shortHash}\` **${match.subject}**  _by ${match.author}_  (priority: ${match.priority})`);
	lines.push(
		`    hash: ${match.hash}  matched triggers: ${match.matchedTriggerIds.join(', ')}` +
			`  — call \`clear_trigger_matches\` once reviewed, or it will keep reappearing`,
	);
	if (match.files.length > 0) {
		const shown = match.files.slice(0, 10);
		for (const f of shown) lines.push(`    - ${f}`);
		if (match.files.length > shown.length) {
			lines.push(`    - _…and ${match.files.length - shown.length} more_`);
		}
	}
	return lines.join('\n');
}

async function buildCommitTriggersSection(member, triggersAdapter) {
	if (!triggersAdapter) return null;
	const matches = await triggersAdapter.pendingMatches(member).catch(() => []);
	if (matches.length === 0) return null;
	return matches.map(formatCommitMatchForPrompt).join('\n');
}

function formatWatchObservationForPrompt(obs) {
	const lines = [];
	const label =
		obs.status === 'error'
			? 'PROBE ERROR'
			: obs.status === 'hit'
				? 'hit'
				: obs.status === 'clear'
					? 'cleared'
					: 'changed';
	const was = obs.previousStatus && obs.previousStatus !== obs.status ? `, was ${obs.previousStatus}` : '';
	lines.push(`- \`${obs.probe}\` **${label}**${obs.reason ? ` — ${obs.reason}` : ''}  \`(id: ${obs.watchId})\``);
	lines.push(
		`    priority: ${obs.priority}  observed: ${obs.observedAt}${obs.exitCode != null ? `  exit: ${obs.exitCode}` : ''}${was}`,
	);
	if (obs.error) lines.push(`    probe did not run: ${obs.error}`);
	const out = (obs.output ?? '').split('\n').filter((l) => l.trim());
	const shown = out.slice(0, 10);
	for (const l of shown) lines.push(`    ${l}`);
	if (out.length > shown.length) lines.push(`    _…and ${out.length - shown.length} more line(s)_`);
	return lines.join('\n');
}

/** Returns the section text plus the observations it shows — the set a clean exit acknowledges. */
async function buildWatchesSection(member, watchesAdapter) {
	if (!watchesAdapter) return { text: null, delivered: [] };
	const observations = await watchesAdapter.pendingObservations(member).catch(() => []);
	if (observations.length === 0) return { text: null, delivered: [] };
	return { text: observations.map(formatWatchObservationForPrompt).join('\n'), delivered: observations };
}

/**
 * Returns `{ prompt, delivered }`. `delivered.watches` is exactly what the
 * prompt showed; the runner acknowledges that set on a clean exit, never a
 * fresh read that could include something observed mid-cycle. `lane` is the
 * lane this runner is (lane.mjs), if it is one.
 */
export async function buildCyclePrompt(member, priority, teamDir, adapters = {}, lane = null) {
	const memberDir = join(teamDir, 'members', member.name);
	const rulesFile = join(TEAMOS_ROOT, 'agent-rules', 'cycle.md');

	const [
		rules,
		orgDoc,
		memosSection,
		projectsDoc,
		membersDoc,
		profile,
		state,
		todosText,
		waitingText,
		scheduleSections,
		triggersSection,
		watchesSection,
	] = await Promise.all([
		readTextOrEmpty(rulesFile),
		readTextOrEmpty(join(teamDir, 'org.md')),
		buildMemosSection(teamDir, member.name),
		readTextOrEmpty(join(teamDir, 'projects.json')),
		readTextOrEmpty(join(teamDir, 'members.json')),
		readTextOrEmpty(join(memberDir, 'profile.md')),
		readTextOrEmpty(join(memberDir, 'state.md')),
		buildTodoSection(member.name, adapters.tasks, { lane }),
		buildWaitingSection(member.name, adapters.tasks),
		buildScheduleSections(member.name, adapters.schedule, { lane }),
		buildCommitTriggersSection(member.name, adapters.triggers),
		buildWatchesSection(member.name, adapters.watches),
	]);

	const stateWarning = stateBudgetWarning(Buffer.byteLength(state, 'utf-8'));

	const parts = [
		`# TeamOS Cycle: ${member.name} (${member.title})`,
		`# Priority: ${priority}`,
		`# Time: ${formatTimestamp()}`,
		'# Team directory: team/',
		`# Member directory: team/members/${member.name}/`,
		'',
		'## Organization',
		'',
		orgDoc,
		'',
		'## Memos',
		'',
		memosSection.text,
		'',
		'## Projects',
		'',
		projectsDoc,
		'',
		'## Team Members',
		'',
		membersDoc,
		'',
		'---',
		'',
		`## Your Profile (${member.name})`,
		'',
		profile || '_No profile found._',
		'',
		'## Your Current State',
		'',
		...(stateWarning ? [stateWarning, ''] : []),
		state || '_No state file found._',
		'',
		'## Your TODOs',
		'',
		todosText,
		...waitingLines(waitingText),
		'',
		'## Due Events',
		'',
		scheduleSections.due,
		'',
		'## Upcoming Events',
		'',
		scheduleSections.upcoming,
	];

	if (triggersSection) {
		parts.push(
			'',
			'## Commit Triggers Fired',
			'',
			'New commits in the host repo matched your trigger subscriptions. Review them as part of this cycle.',
			'',
			triggersSection,
		);
	}

	if (watchesSection.text) {
		parts.push(
			'',
			'## Watches Fired',
			'',
			'A probe you watch changed state. These are host-side conditions — no message, todo, event or commit reports them. Handle them as part of this cycle; they are acknowledged only when this cycle succeeds.',
			'',
			watchesSection.text,
		);
	}

	const inboxSection = await buildInboxSection(member.name, adapters.messaging);
	parts.push(...inboxSection);

	parts.push(...buildToolsPromptSection('cycle'));

	parts.push(
		'',
		'## Cycle Rules',
		'',
		rules,
		...(lane ? lanePromptLines(lane) : []),
		'',
		'----',
		'',
		`Execute a cycle for **${member.name}** at priority level **${priority}**.`,
	);

	return {
		prompt: parts.join('\n'),
		delivered: { watches: watchesSection.delivered, memosThrough: memosSection.through },
	};
}

// ─── Cycle execution ───────────────────────────────────────────────────────────

/**
 * After a clean cycle, find what the member left uncommitted (see leftovers.mjs) and resume its
 * session once to commit, stash or revert it.  Whatever survives that is logged, not retried: a
 * member that can't clean up in one turn needs a person, not a loop.  Never throws — the cycle
 * already succeeded.
 */
async function resolveLeftovers({
	member,
	prompt,
	repoRoot,
	teamDir,
	currentLog,
	mcpContext,
	opts,
	settings,
	treeBefore,
	sessionId,
	notes,
	onSpawn,
}) {
	try {
		// Paths a dashboard chat changed during the cycle are the chat's to resolve, not this member's.
		// Chats work in the main checkout, so their claims say nothing about a lane's.
		const chatClaims = async () => (opts.lane ? {} : readClaims(teamDir));
		const after = snapshotDirty(repoRoot, teamDir);
		const left = withoutClaimed(leftoversSince(treeBefore, after), await chatClaims(), after);
		if (left.length === 0) return;
		const list = left.map((l) => `${l.status} ${l.path}`).join(', ');
		console.log(`[runner] ${member.name} left ${left.length} uncommitted change(s): ${list}`);
		if (!sessionId || !agentSupportsResume(opts.agent)) {
			console.warn(`[runner] Cannot resume ${member.name}'s session to clean up; leaving them for a person.`);
			return;
		}
		console.log(`[runner] Resuming ${member.name}'s session to resolve them.`);
		await appendFile(currentLog, `\n[runner] Leftover check: resuming session ${sessionId} for ${left.length} path(s)\n`);
		const code = await runAgent(opts.agent, prompt, repoRoot, currentLog, mcpContext, {
			resume: { sessionId, message: buildCleanupPrompt(left) },
			agentOptions: { model: settings.model, effort: settings.effort },
			notes,
			onSpawn,
		});
		const afterCleanup = snapshotDirty(repoRoot, teamDir);
		const still = withoutClaimed(leftoversSince(treeBefore, afterCleanup), await chatClaims(), afterCleanup);
		if (still.length > 0) {
			console.warn(
				`[runner] ${member.name} still left ${still.length} change(s) after cleanup (exit ${code}): ${still.map((l) => l.path).join(', ')}`,
			);
		} else {
			console.log(`[runner] ${member.name} resolved its leftovers.`);
		}
	} catch (err) {
		console.error(`[runner] Leftover check failed for ${member.name}: ${err.message}`);
	}
}

/** Run one member's cycle, the caller holding their `claim`. Returns the error a failed agent left, or null. */
async function runMember({ member, claim, priority, cycleCount, opts, teamDir, logsDir, version, repoRoot, failureState, adapters }) {
	let error = null;
	// Whoever takes over this claim, should the runner die, has to know which process to end.
	const onSpawn = (pid) => {
		claim.update({ agent: procId(pid) }).catch(() => {});
	};
	const currentLog = buildLogPath(logsDir, member.name, priority);
	const base = { model: opts.model, effort: opts.effort };
	const settings = await resolveCycleSettings(member.name, priority, teamDir, adapters, base, { lane: opts.lane });
	const effortLine = `${settings.effort}${settings.setBy.length ? ` (set by ${settings.setBy.join(', ')})` : ''}`;

	console.log(
		[
			`${'─'.repeat(72)}`,
			`  ${member.name} (${member.title})`,
			`  Priority: ${priority}  |  Cycle: ${cycleCount}`,
			`  Model: ${settings.model}  |  Effort: ${effortLine}`,
			`  Log: ${currentLog}`,
			`${'─'.repeat(72)}`,
		].join('\n'),
	);

	await writeFile(
		currentLog,
		[
			`Member: ${member.name} (${member.title})`,
			`Priority: ${priority}`,
			...(opts.lane ? [`Lane: ${opts.lane.name}`] : []),
			`Agent: ${opts.agent}`,
			`Model: ${settings.model}`,
			`Effort: ${effortLine}`,
			`TeamOS: ${version}`,
			`Started: ${new Date().toISOString()}`,
			'═'.repeat(72),
			'',
		].join('\n'),
	);

	// Capture cycleStart before building the prompt so acknowledgeDue uses
	// the same "now" the agent saw — events that become due mid-cycle wait
	// for the next pass instead of being silently advanced.
	const cycleStart = new Date();
	const { prompt, delivered } = await buildCyclePrompt(member, priority, teamDir, adapters, opts.lane);
	const mcpContext =
		adapters.messaging || adapters.tasks || adapters.schedule || adapters.triggers || adapters.watches
			? {
					teamDir,
					memberName: member.name,
					messagingAdapterName: opts.messaging,
					tasksAdapterName: opts.tasks,
					scheduleAdapterName: opts.schedule,
					triggersAdapterName: opts.triggers,
					watchesAdapterName: opts.watches,
				}
			: undefined;
	const treeBefore = opts.leftoverCheck ? snapshotDirty(repoRoot, teamDir) : null;
	let sessionId = null;
	// Lets a person send the member a note while it works (docs/running-notes.md).
	const notes = agentTakesNotes(opts.agent)
		? await openRun(teamDir, { member: member.name, priority, logFile: currentLog }).catch((err) => {
				console.error(`[runner] ${member.name} can't be sent notes this cycle: ${err.message}`);
				return null;
			})
		: null;
	const exitCode = await runAgent(opts.agent, prompt, repoRoot, currentLog, mcpContext, {
		agentOptions: { model: settings.model, effort: settings.effort },
		notes,
		onSession: (id) => {
			sessionId ??= id;
		},
		onSpawn,
	});
	if (exitCode === 0 && treeBefore) {
		await resolveLeftovers({
			member,
			prompt,
			repoRoot,
			teamDir,
			currentLog,
			mcpContext,
			opts,
			settings,
			treeBefore,
			sessionId,
			notes,
			onSpawn,
		});
	}
	if (notes) await closeRun(notes);

	if (exitCode !== 0) {
		failureState.consecutive++;
		error = `Agent exited with code ${exitCode} for member: ${member.name}`;
		console.error(`\n${error}`);
		console.error(`Log: ${currentLog}`);
	} else {
		failureState.consecutive = 0;
		// Only acknowledge on success — on failure, due events fire again
		// next cycle (at-least-once semantics).
		if (adapters.schedule) {
			const served = leavesMarked(opts.lane) ? { mainLoop: false } : {};
			await adapters.schedule.acknowledgeDue(member.name, cycleStart, served).catch((err) => {
				console.error(`[runner] acknowledgeDue failed for ${member.name}: ${err.message}`);
			});
		}
		// Commit triggers need no post-cycle acknowledgement: pendingMatches
		// advances the scan cursor eagerly (before the agent runs) and a match,
		// once found, is durable until the agent calls clear_trigger_matches —
		// see triggers/file.mjs.
		if (adapters.watches) {
			await adapters.watches.acknowledgeObservations(member.name, delivered.watches).catch((err) => {
				console.error(`[runner] watches.acknowledgeObservations failed for ${member.name}: ${err.message}`);
			});
		}
		await acknowledgeMemos(teamDir, member.name, delivered.memosThrough).catch((err) => {
			console.error(`[runner] acknowledgeMemos failed for ${member.name}: ${err.message}`);
		});
	}

	return error;
}

export async function runCycle({
	membersWithWork,
	priority,
	cycleCount,
	opts,
	teamDir,
	logsDir,
	version,
	repoRoot,
	startTime,
	useTimeout,
	failureState,
	syncAdapter,
	adapters,
	wake = null,
}) {
	let memberRuns = 0;
	let skipped = 0;
	let lastServed = null;
	let lastError = null;
	let stopped = false;
	let preempted = false;

	for (const member of membersWithWork) {
		if (useTimeout && Date.now() - startTime >= MAX_RUN_MS) break;
		if (await checkStop(teamDir, opts.runner)) {
			stopped = true;
			break;
		}
		if ((await waitWhilePaused(teamDir, opts.runner)) === 'stop') {
			stopped = true;
			break;
		}
		// Someone is due now (wake.mjs: a host marker or an on-time event): yield
		// the rest of this cycle so they run next. The pass rescans afterwards.
		if (wake && memberRuns > 0 && (await wake.pending())) {
			preempted = true;
			console.log(`[runner] Wake due — yielding after ${memberRuns} of ${membersWithWork.length} member(s).`);
			break;
		}

		// Exponential backoff after consecutive failures (e.g. network outage)
		if (failureState.consecutive > 0) {
			const delay = Math.min(BACKOFF_INITIAL_MS * 2 ** (failureState.consecutive - 1), BACKOFF_MAX_MS);
			console.log(
				`[runner] ${failureState.consecutive} consecutive failure(s) — backing off ${Math.round(delay / 1000)}s before next member.`,
			);
			await new Promise((r) => setTimeout(r, delay));
			if (await checkStop(teamDir, opts.runner)) {
				stopped = true;
				break;
			}
		}

		// One runner at a time has a member; one that is busy is skipped, not waited for.
		const runner = opts.runner ?? MAIN;
		if (opts.lane) await checkLink(opts.lane);
		const claim = await claimMember(teamDir, member.name, runner);
		if (!claim) {
			skipped++;
			console.log(`[runner] ${member.name} is running elsewhere — skipping.`);
			continue;
		}
		try {
			// This list was made before the members ahead of this one ran. With other
			// runners about, one of them may have done this member's work since.
			const stillHasWork = () => memberHasWork(member.name, priority, teamDir, adapters, { lane: opts.lane });
			if ((await otherRunners(teamDir, runner)).length > 0 && !(await stillHasWork())) {
				skipped++;
				console.log(`[runner] ${member.name} has no ${priority} work left — skipping.`);
				continue;
			}
			memberRuns++;
			lastServed = member.name;
			lastError =
				(await runMember({
					member,
					claim,
					priority,
					cycleCount,
					opts,
					teamDir,
					logsDir,
					version,
					repoRoot,
					failureState,
					adapters,
				})) ?? lastError;
			if (opts.lane) await noteLaneRun(teamDir, member.name, Date.now(), opts.lane);
		} finally {
			await claim.release();
		}

		console.log(`\n  Complete: ${member.name}\n`);

		if (membersWithWork.indexOf(member) < membersWithWork.length - 1 && failureState.consecutive === 0) {
			await new Promise((r) => setTimeout(r, 500));
		}
	}

	// Commit/sync after cycle
	if (!opts.noCommit && syncAdapter) {
		const names = membersWithWork.map((m) => m.name).join(', ');
		const label = `cycle ${cycleCount} (${priority}): ${names}`;
		await syncAdapter.push(repoRoot, label);
	}

	return { memberRuns, skipped, lastServed, stopped, lastError, preempted };
}

// ─── Pass execution ────────────────────────────────────────────────────────────

export async function runPass({
	opts,
	teamDir,
	logsDir,
	version,
	repoRoot,
	members,
	schedulerState,
	useTimeout,
	syncAdapter,
	adapters,
	wake = null,
}) {
	const { lastServedAt, lastServedMember, vruntime } = schedulerState;
	const weights = opts.weights;
	const startTime = Date.now();
	let cycleCount = 0;
	let totalMemberRuns = 0;
	const budgetSpent = {};
	const passErrors = [];
	const failureState = { consecutive: 0 };

	// Pull latest state before pass (S3 adapter syncs from remote; git adapter is no-op)
	if (syncAdapter) {
		await syncAdapter.pull(repoRoot);
	}

	// Eligible priorities based on --priority flag (this level and all below)
	const startIdx = PRIORITY_ORDER.indexOf(opts.priority);
	const eligiblePriorities = PRIORITY_ORDER.slice(startIdx);

	function isBudgetExhausted(priority) {
		const cap = opts.budgets[priority];
		if (cap == null) return false;
		return (budgetSpent[priority] ?? 0) >= cap;
	}

	while (cycleCount < opts.maxCycles) {
		// Probe host-side conditions before scanning for work. The adapter
		// throttles itself, so calling this every cycle is cheap. The main loop
		// does it for everyone; a lane only reads the results.
		if (adapters.watches && !opts.lane) {
			for (const member of members) {
				await adapters.watches.poll(member.name).catch((err) => {
					console.error(`[runner] watches.poll failed for ${member.name}: ${err.message}`);
				});
			}
		}

		if (useTimeout && Date.now() - startTime >= MAX_RUN_MS) {
			return { cycleCount, totalMemberRuns, stopped: false, timedOut: true, passErrors };
		}

		if (await checkStop(teamDir, opts.runner)) {
			return { cycleCount, totalMemberRuns, stopped: true, timedOut: false, passErrors };
		}
		if ((await waitWhilePaused(teamDir, opts.runner)) === 'stop') {
			return { cycleCount, totalMemberRuns, stopped: true, timedOut: false, passErrors };
		}

		// Someone has a machine alert or an on-time event waiting (wake.mjs): run
		// them now, at pressing, outside the fair scheduler's accounting.
		const woken = wake ? await wake.take() : [];
		if (woken.length > 0) {
			cycleCount++;
			console.log(`\n[runner] Cycle ${cycleCount}, wake (pressing), members: ${woken.map((m) => m.name).join(', ')}`);
			const result = await runCycle({
				membersWithWork: woken,
				priority: 'pressing',
				cycleCount,
				opts,
				teamDir,
				logsDir,
				version,
				repoRoot,
				startTime,
				useTimeout,
				failureState,
				syncAdapter,
				adapters,
			});
			totalMemberRuns += result.memberRuns;
			if (result.lastError) passErrors.push(result.lastError);
			if (result.stopped) return { cycleCount, totalMemberRuns, stopped: true, timedOut: false, passErrors };
			continue;
		}

		// Scan all eligible priorities for work
		const candidates = [];
		const { free, busy } = await splitBusy(teamDir, members);
		for (const priority of eligiblePriorities) {
			if (isBudgetExhausted(priority)) continue;
			const cadence = opts.cadences[priority];
			if (cadence && Date.now() - (lastServedAt[priority] ?? 0) < cadence) continue;
			const membersWithWork = await getMembersWithWork(free, priority, teamDir, adapters, { lane: opts.lane });
			if (membersWithWork.length > 0) {
				candidates.push({ priority, members: membersWithWork });
			}
		}

		if (candidates.length === 0) {
			const elsewhere = busy.map((b) => `${b.name} (${b.runner})`).join(', ');
			console.log(`\n[runner] No work at any eligible priority${elsewhere ? `; running elsewhere: ${elsewhere}` : ''}.`);
			break;
		}

		// Pick priority with lowest vruntime
		const pickedPriority = pickNextPriority(vruntime, candidates);
		const picked = candidates.find((c) => c.priority === pickedPriority);

		// Rotate members for round-robin fairness, then trim to budget
		let membersToRun = picked.members;
		const cap = opts.budgets[pickedPriority];
		if (cap != null) {
			membersToRun = rotateAfter(membersToRun, lastServedMember[pickedPriority]);
			const remaining = cap - (budgetSpent[pickedPriority] ?? 0);
			if (membersToRun.length > remaining) {
				membersToRun = membersToRun.slice(0, remaining);
			}
		}

		cycleCount++;
		const vrt = (vruntime[pickedPriority] ?? 0).toFixed(3);
		console.log(
			`\n[runner] Cycle ${cycleCount}, priority: ${pickedPriority} (vrt=${vrt}), ` +
				`members: ${membersToRun.map((m) => m.name).join(', ')}`,
		);

		const result = await runCycle({
			membersWithWork: membersToRun,
			priority: pickedPriority,
			cycleCount,
			opts,
			teamDir,
			logsDir,
			version,
			repoRoot,
			startTime,
			useTimeout,
			failureState,
			syncAdapter,
			adapters,
			wake,
		});
		totalMemberRuns += result.memberRuns;
		if (result.lastError) passErrors.push(result.lastError);
		// Nobody ran because other runners got to them first: this priority wasn't served.
		if (result.memberRuns === 0 && result.skipped > 0 && !result.stopped) continue;
		budgetSpent[pickedPriority] = (budgetSpent[pickedPriority] ?? 0) + result.memberRuns;
		// The last member that actually ran: a cycle can yield to a wake early.
		if (result.lastServed) lastServedMember[pickedPriority] = result.lastServed;
		lastServedAt[pickedPriority] = Date.now();

		// Advance vruntime for the served priority and normalize
		vruntime[pickedPriority] = (vruntime[pickedPriority] ?? 0) + 1 / (weights[pickedPriority] ?? 1);
		normalizeVruntimes(vruntime);

		if (result.stopped) return { cycleCount, totalMemberRuns, stopped: true, timedOut: false, passErrors };
	}

	return { cycleCount, totalMemberRuns, stopped: false, timedOut: false, passErrors };
}
