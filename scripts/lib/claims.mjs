import { mkdir, readdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isProcAlive, lockHolder, lockPath, lockState, pidOf, tryLock } from './lock.mjs';
import { checkPause, pathExists, STOP_FILE } from './util.mjs';

/**
 * What the runners over one team/ agree on: which runners there are, which
 * member each is running, and when to stop.
 *
 * A runner is the main loop (`main`), a lane (its own name; see lane.mjs), or
 * a second run started by hand beside the main loop (`main-<pid>`). Each holds
 * the lock `runner-<name>` while it lives and `run-<Member>` around a member's
 * cycle. Both are ordinary locks (lock.mjs), so a dead runner's are free again
 * without anyone tidying up.
 */

export const MAIN = 'main';

/** Only decides when the holder can't be looked up, e.g. after a container restart. */
const CLAIM_STALE_MS = 60_000;
const REGISTER_POLL_MS = 2000;
const PAUSE_POLL_MS = 30 * 1000;

const claimPath = (teamDir, member) => lockPath(teamDir, `run-${member}`);
const RUNNER_FILE = /^runner-(.+)\.lock$/;

// ─── Members ───────────────────────────────────────────────────────────────────

/**
 * Claim a member for one cycle: a lock handle, or null when another runner has
 * them. A runner that died may have left its agent running, still working as
 * the member with nobody reading it, so taking over its claim ends that agent.
 */
export function claimMember(teamDir, member, runner = MAIN) {
	return tryLock(claimPath(teamDir, member), {
		staleMs: CLAIM_STALE_MS,
		info: { member, runner, since: new Date().toISOString() },
		onTakeover: ({ agent }) => {
			if (!isProcAlive(agent)) return;
			console.warn(`[runner] Ending the agent a dead runner left working as ${member} (pid ${pidOf(agent)}).`);
			try {
				process.kill(pidOf(agent), 'SIGKILL');
			} catch {
				/* it ended by itself */
			}
		},
	});
}

/** The runner cycling `member` now, or null. */
export async function busyWith(teamDir, member) {
	const holder = await lockHolder(claimPath(teamDir, member), { staleMs: CLAIM_STALE_MS });
	return holder && (holder.runner ?? 'another runner');
}

/** Split members into those free to run and those another runner has: `{ free, busy: [{ name, runner }] }`. */
export async function splitBusy(teamDir, members) {
	const free = [];
	const busy = [];
	for (const member of members) {
		const runner = await busyWith(teamDir, member.name);
		if (runner) busy.push({ name: member.name, runner });
		else free.push(member);
	}
	return { free, busy };
}

// ─── Runners ───────────────────────────────────────────────────────────────────

/** Each runner's own stop file. */
export function ownStopFile(teamDir, runner) {
	return join(teamDir, '.logs', `${runner}.stop`);
}

/**
 * Sign on as a runner: `{ name, release }`. A lane whose name is in use throws;
 * a run started beside the main loop gets a name of its own. A stop file left
 * for an earlier runner of this name is dropped.
 */
export async function registerRunner(teamDir, name = MAIN) {
	const options = { staleMs: CLAIM_STALE_MS, info: { runner: name, since: new Date().toISOString() } };
	const path = lockPath(teamDir, `runner-${name}`);
	const deadline = Date.now() + CLAIM_STALE_MS * 1.5;
	let lock;
	while (!(lock = await tryLock(path, options))) {
		const holder = await lockHolder(path, options);
		if (holder?.alive || Date.now() > deadline) {
			if (name === MAIN) return registerRunner(teamDir, `${MAIN}-${process.pid}`);
			throw new Error(`Lane "${name}" is already running (pid ${holder?.pid ?? 'unknown'}).`);
		}
		// Left by a runner we can't look up. If it died its lock ages out within a minute.
		await new Promise((r) => setTimeout(r, REGISTER_POLL_MS));
	}
	await unlink(ownStopFile(teamDir, name)).catch(() => {});
	return { name, release: lock.release };
}

/** Names of the other runners alive now. */
export async function otherRunners(teamDir, name) {
	const files = await readdir(dirname(lockPath(teamDir, 'x'))).catch(() => []);
	const others = [];
	for (const file of files) {
		const other = RUNNER_FILE.exec(file)?.[1];
		if (other && other !== name && (await lockHolder(lockPath(teamDir, `runner-${other}`), { staleMs: CLAIM_STALE_MS }))) {
			others.push(other);
		}
	}
	return others;
}

/**
 * Whether this runner should stop now; asking uses the request up.
 *
 * `team/.stop` stops every runner, but a file can only be used up once. So the
 * first runner to see it writes each other live runner its own stop file, then
 * deletes it. Dying in between leaves `.stop` for the next one to do it again.
 */
export async function checkStop(teamDir, runner = MAIN) {
	const stopFile = join(teamDir, STOP_FILE);
	let stop = false;
	if (await pathExists(stopFile)) {
		await lockState(teamDir, 'stop', async () => {
			if (!(await pathExists(stopFile))) return; // handed on while we waited, to us too
			stop = true;
			for (const other of await otherRunners(teamDir, runner)) {
				await mkdir(dirname(ownStopFile(teamDir, other)), { recursive: true });
				await writeFile(ownStopFile(teamDir, other), '');
			}
			await unlink(stopFile).catch(() => {});
		});
	}
	const own = ownStopFile(teamDir, runner);
	if (await pathExists(own)) {
		await unlink(own).catch(() => {});
		stop = true;
	}
	return stop;
}

/**
 * Block until `team/.pause` is removed. Returns 'stop' if a stop is asked for
 * while paused (callers should bail), otherwise 'ok'. Logs once on entering
 * pause and once on resume to avoid spamming the log every 30s.
 */
export async function waitWhilePaused(teamDir, runner = MAIN) {
	let loggedPause = false;
	while (await checkPause(teamDir)) {
		if (await checkStop(teamDir, runner)) return 'stop';
		if (!loggedPause) {
			console.log('[runner] Paused (team/.pause detected) — holding until removed.');
			loggedPause = true;
		}
		await new Promise((r) => setTimeout(r, PAUSE_POLL_MS));
	}
	if (loggedPause) console.log('[runner] Resumed (team/.pause cleared).');
	return 'ok';
}
