import { execFileSync } from 'node:child_process';
import { appendFile, mkdir, readFile, realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { MAIN } from './claims.mjs';
import { updateJson } from './lock.mjs';
import { mainLoopDue } from './state.mjs';

/**
 * A lane: a second runner beside the main loop, so several members work at
 * once. It runs from its own checkout of the host project, where `team` is a
 * symbolic link to the main one's team/ directory.
 *
 * The runner itself uses the directory the link leads to, never the link: an
 * agent that cleans its checkout (`git clean -fdx`) can remove the link, and
 * writing through a path that is gone would quietly start a second, empty team.
 */

const NAME = /^[a-z0-9][a-z0-9-]*$/;

const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** What's wrong with these options for a lane, or null. */
export function laneOptionError({ lane, members, member, clerkOnly, laneHeavy, lanePrompt }) {
	if (!lane) {
		if (laneHeavy) return '--lane-heavy needs --lane';
		return members ? '--members needs --lane (use --member to run one member)' : null;
	}
	if (!NAME.test(lane) || lane === MAIN || lane.startsWith(`${MAIN}-`)) {
		return `--lane: "${lane}" is not a usable name: lowercase letters, digits and "-", and not "${MAIN}"`;
	}
	if (!members?.length) return '--lane needs --members <name,...>: who it may run';
	if (member || clerkOnly) return `--lane can't be combined with ${member ? '--member' : '--clerk-only'}`;
	if (laneHeavy && !lanePrompt) return '--lane-heavy needs --lane-prompt <file>: what of the marked work the lane may do';
	return null;
}

/**
 * Check a lane's checkout and read its prompt file.
 * @returns {Promise<{ name: string, checkout: string, teamDir: string, prompt: string, heavy: boolean }>}
 */
export async function openLane({ name, checkout, promptFile, heavy = false }) {
	const link = join(checkout, 'team');
	const teamDir = await realpath(link);
	if (dirname(teamDir) === (await realpath(checkout))) {
		throw new Error(`Lane "${name}" must run from its own checkout, where team is a link to the main one's; ${checkout} holds team/ itself.`);
	}
	if (git(checkout, ['ls-files', '--', 'team'])) {
		throw new Error('team/ is tracked by git in this project, so a checkout that links it would commit its deletion. Lanes need team/ kept out of git.');
	}
	await ignoreLink(checkout);
	const prompt = promptFile ? await readFile(resolve(promptFile), 'utf-8') : '';
	return { name, checkout, teamDir, prompt, heavy };
}

/** The usual ignore entry, `team/`, matches a directory but not a link, so `git add -A` would commit it. */
async function ignoreLink(checkout) {
	try {
		git(checkout, ['check-ignore', '-q', 'team']);
		return;
	} catch (err) {
		if (err.status !== 1) throw err;
	}
	const file = resolve(checkout, git(checkout, ['rev-parse', '--git-path', 'info/exclude']));
	await mkdir(dirname(file), { recursive: true });
	await appendFile(file, '\n# teamos lane: team is a link to the shared team directory\n/team\n');
	git(checkout, ['check-ignore', '-q', 'team']);
}

/** Throws unless the checkout's `team` still leads to the shared directory: without it a member would work on nothing. */
export async function checkLink({ name, checkout, teamDir }) {
	const now = await realpath(join(checkout, 'team')).catch(() => null);
	if (now !== teamDir) {
		throw new Error(`Lane "${name}": ${join(checkout, 'team')} no longer leads to ${teamDir}. Put the link back and start the lane again.`);
	}
}

// ─── Marked work ───────────────────────────────────────────────────────────────

/** Whether this runner leaves items marked `mainLoop` alone: a lane does, unless it is a heavy one (`--lane-heavy`). */
export const leavesMarked = (lane) => !!lane && !lane.heavy;

/** Whether `member` has work marked `mainLoop` at `priority` or higher. A due event is due at any priority. */
async function hasMarkedWork(member, priority, adapters, now) {
	const marked = { mainLoop: true };
	return (
		!!(await adapters.tasks?.hasActionableTodos(member, priority, marked)) ||
		!!(await adapters.schedule?.hasDueEvents(member, new Date(now), marked))
	);
}

/**
 * After a member's cycle in a heavy lane, how long heavy lanes leave them alone.
 * Marked work that is still there may be some the lane isn't allowed to do, and
 * would otherwise bring it back at once, for nothing, until the main loop did it.
 */
export const HEAVY_GAP_MS = 30 * 60 * 1000;

/** Whether a heavy lane should run `member` at `priority`: only for marked work; the cycle then serves the rest too. */
export async function heavyLaneHasWork(teamDir, member, priority, adapters, now = Date.now()) {
	const runs = await readRuns(heavyRunsPath(teamDir));
	return now - (runs[member] ?? 0) >= HEAVY_GAP_MS && hasMarkedWork(member, priority, adapters, now);
}

// ─── The main loop's turn ──────────────────────────────────────────────────────

/**
 * After a member's cycle in a lane, how long every lane leaves them alone while
 * they have work marked `mainLoop` that the main loop would do now. Lanes come
 * back within minutes and a claimed member is skipped, so without this the main
 * loop would seldom find them free. The limit is for a main loop busy with a
 * long pass: until it gets to them, they still run in a lane this often.
 *
 * Heavy lanes don't wait for it: they are there to do that work. But their
 * cycles start it like any lane's. What is marked after one is mostly what only
 * the main loop can do, and the cycle served the member's other work as well.
 */
export const MAIN_TURN_MS = 30 * 60 * 1000;

/** When each member's last cycle in any lane ended: `{ [member]: ms }`. */
const laneRunsPath = (teamDir) => join(teamDir, '.logs', 'lane-runs.json');
/** The same for heavy lanes only. */
const heavyRunsPath = (teamDir) => join(teamDir, '.logs', 'lane-heavy-runs.json');
const readRuns = (path) => readFile(path, 'utf-8').then(JSON.parse).catch(() => ({}));

/** Note that a member's cycle in a lane (`heavy` or not) just ended. Call it before giving up the claim. */
export async function noteLaneRun(teamDir, member, now = Date.now(), { heavy = false } = {}) {
	for (const path of [laneRunsPath(teamDir), ...(heavy ? [heavyRunsPath(teamDir)] : [])]) {
		await updateJson(teamDir, 'lane-runs', path, {}, (runs) => {
			runs[member] = now;
		}).catch((err) => console.warn(`[runner] Couldn't note ${member}'s lane run: ${err.message}`));
	}
}

/** Whether the lanes, heavy ones aside, should leave `member` to the main loop for now. */
export async function isMainLoopsTurn(teamDir, member, adapters, now = Date.now()) {
	const runs = await readRuns(laneRunsPath(teamDir));
	if (now - (runs[member] ?? 0) >= MAIN_TURN_MS) return false;
	const due = await mainLoopDue(join(teamDir, '.logs'), now);
	return !!due && hasMarkedWork(member, due, adapters, now);
}

const LIGHT_LINE =
	"- Work that needs a browser, a test suite, a build or a dev server is not for a lane. If a todo or event you find needs one and isn't marked for the main loop, set `mainLoop: true` on it (`update_todo`, `update_event`) and move on to other work. Don't mark it blocked: the main loop will do it. If a message asks for such work, make it a todo with `mainLoop: true` and archive the message.";
const HEAVY_LINE =
	"- Unlike other lanes, this one may do work marked for the main loop (`[main loop]`, `mainLoop: true`): work that needs a browser, a test suite, a build or a dev server. The text at the end of this section says how much of that is allowed here. Leave what it doesn't allow and move on to other work: keep such a todo marked, or set `mainLoop: true` on it (`update_todo`), and say in its notes what it still needs. Don't mark it blocked: the main loop will do it. A due event is cleared after this cycle, so if you must leave one, first add a todo with `mainLoop: true` for it. If a message asks for work you must leave, make it a todo with `mainLoop: true` and archive the message.";

/** The prompt section a lane adds to each cycle. */
export function lanePromptLines(lane) {
	return [
		'',
		`## This Cycle's Lane: ${lane.name}`,
		'',
		'Other members are running at the same time as you, some in another checkout of this project.',
		`- Yours is \`${lane.checkout}\`. Keep code changes in it. It may be behind the remote; bring it up to date before relying on it.`,
		'- `team/` in it is a link to the directory everyone shares. Never commit, move or delete the link. Give `find`, `du` and the like `team/` with the slash, or they stop at the link.',
		'- Files under `team/` that others also edit can change under you: read one again just before you edit it.',
		lane.heavy ? HEAVY_LINE : LIGHT_LINE,
		...(lane.prompt.trim() ? ['', lane.prompt.trim()] : []),
	];
}
