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
export function laneOptionError({ lane, members, member, clerkOnly }) {
	if (!lane) return members ? '--members needs --lane (use --member to run one member)' : null;
	if (!NAME.test(lane) || lane === MAIN || lane.startsWith(`${MAIN}-`)) {
		return `--lane: "${lane}" is not a usable name: lowercase letters, digits and "-", and not "${MAIN}"`;
	}
	if (!members?.length) return '--lane needs --members <name,...>: who it may run';
	if (member || clerkOnly) return `--lane can't be combined with ${member ? '--member' : '--clerk-only'}`;
	return null;
}

/**
 * Check a lane's checkout and read its prompt file.
 * @returns {Promise<{ name: string, checkout: string, teamDir: string, prompt: string }>}
 */
export async function openLane({ name, checkout, promptFile }) {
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
	return { name, checkout, teamDir, prompt };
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

// ─── The main loop's turn ──────────────────────────────────────────────────────

/**
 * After a member's cycle in a lane, how long every lane leaves them alone while
 * they have work marked `mainLoop` that the main loop would do now. Lanes come
 * back within minutes and a claimed member is skipped, so without this the main
 * loop would seldom find them free. The limit is for a main loop busy with a
 * long pass: until it gets to them, they still run in a lane this often.
 */
export const MAIN_TURN_MS = 30 * 60 * 1000;

/** When each member's last cycle in any lane ended: `{ [member]: ms }`. */
const laneRunsPath = (teamDir) => join(teamDir, '.logs', 'lane-runs.json');

/** Note that a member's cycle in a lane just ended. Call it before giving up the claim. */
export async function noteLaneRun(teamDir, member, now = Date.now()) {
	await updateJson(teamDir, 'lane-runs', laneRunsPath(teamDir), {}, (runs) => {
		runs[member] = now;
	}).catch((err) => console.warn(`[runner] Couldn't note ${member}'s lane run: ${err.message}`));
}

/** Whether the lanes should leave `member` to the main loop for now. */
export async function isMainLoopsTurn(teamDir, member, adapters, now = Date.now()) {
	const runs = await readFile(laneRunsPath(teamDir), 'utf-8').then(JSON.parse).catch(() => ({}));
	if (now - (runs[member] ?? 0) >= MAIN_TURN_MS) return false;
	const due = await mainLoopDue(join(teamDir, '.logs'), now);
	if (!due) return false;
	const marked = { mainLoop: true };
	return (
		!!(await adapters.tasks?.hasActionableTodos(member, due, marked)) ||
		!!(await adapters.schedule?.hasDueEvents(member, new Date(now), marked))
	);
}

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
		"- Work that needs a browser, a test suite, a build or a dev server is not for a lane. If a todo or event you find needs one and isn't marked for the main loop, set `mainLoop: true` on it (`update_todo`, `update_event`) and move on to other work. Don't mark it blocked: the main loop will do it. If a message asks for such work, make it a todo with `mainLoop: true` and archive the message.",
		...(lane.prompt.trim() ? ['', lane.prompt.trim()] : []),
	];
}
