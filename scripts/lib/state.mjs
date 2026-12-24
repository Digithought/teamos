import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { checkStop, MAIN } from './claims.mjs';
import { replaceFile } from './lock.mjs';
import { DEFAULT_CADENCE_MS, PRIORITY_ORDER } from './scheduler.mjs';
import { checkPause } from './util.mjs';
import { WAKE_POLL_MS } from './wake.mjs';

const IDLE_POLL_MS = 30 * 1000;

/** A lane keeps its own state: it serves other members at its own pace. */
const statePath = (logsDir, lane) => join(logsDir, lane ? `scheduler-state.${lane}.json` : 'scheduler-state.json');

export async function loadSchedulerState(logsDir, lane = null) {
	try {
		const raw = await readFile(statePath(logsDir, lane), 'utf-8');
		const state = JSON.parse(raw);
		const now = Date.now();
		const lastServedAt = {};
		const vruntime = {};
		for (const p of PRIORITY_ORDER) {
			const ts = state.lastServedAt?.[p];
			lastServedAt[p] = typeof ts === 'number' && ts > 0 && ts <= now ? ts : now;
			const v = state.vruntime?.[p];
			vruntime[p] = typeof v === 'number' && Number.isFinite(v) ? v : 0;
		}
		const lastServedMember = state.lastServedMember ?? {};
		const validTs = (v) => (typeof v === 'number' && v > 0 && v <= now ? v : 0);
		const lastClerkAt = validTs(state.lastClerkAt);
		const lastEfficiencyAt = validTs(state.lastEfficiencyAt);
		const wakeConsumed = state.wakeConsumed && typeof state.wakeConsumed === 'object' ? state.wakeConsumed : {};
		console.log('[runner] Restored scheduler state from previous run.');
		return { lastServedAt, lastServedMember, vruntime, lastClerkAt, lastEfficiencyAt, wakeConsumed };
	} catch {
		const lastServedAt = {};
		const vruntime = {};
		for (const p of PRIORITY_ORDER) {
			lastServedAt[p] = Date.now();
			vruntime[p] = 0;
		}
		return { lastServedAt, lastServedMember: {}, vruntime, lastClerkAt: 0, lastEfficiencyAt: 0, wakeConsumed: {} };
	}
}

export async function saveSchedulerState(logsDir, state, lane = null) {
	const out = {
		lastServedAt: state.lastServedAt,
		lastServedMember: state.lastServedMember,
		vruntime: state.vruntime,
		lastClerkAt: state.lastClerkAt,
		lastEfficiencyAt: state.lastEfficiencyAt,
		wakeConsumed: state.wakeConsumed,
		cadences: state.cadences, // for the lanes, below
		updatedAt: new Date().toISOString(),
	};
	await replaceFile(statePath(logsDir, lane), `${JSON.stringify(out, null, '\t')}\n`).catch(() => {});
}

/**
 * The lowest priority the main loop's cadences let it serve now, as a lane sees
 * it; undefined for none. The main loop saves its state between passes, so
 * during one this can name a priority it has already served, never miss a due one.
 */
export async function mainLoopDue(logsDir, now = Date.now()) {
	let state = {};
	try {
		state = JSON.parse(await readFile(statePath(logsDir), 'utf-8'));
	} catch {
		/* no pass finished yet: everything is due */
	}
	const cadences = { ...DEFAULT_CADENCE_MS, ...state.cadences };
	return PRIORITY_ORDER.findLast((p) => now - (state.lastServedAt?.[p] ?? 0) >= cadences[p]);
}

/**
 * Wait for the specified duration, polling for stop files or new work.
 * @param {Function} getMembersWithWork - async function(members, priority, teamDir) => member[]
 * @param {Object} [remote] - optional periodic remote-pull during idle
 * @param {Object} remote.syncAdapter - adapter with pull(workDir)
 * @param {string} remote.workDir - repo root passed to syncAdapter.pull
 * @param {number} remote.intervalMs - min ms between remote pulls (0 disables)
 * @param {Object} [adapters] - the wake-signal adapters; `adapters.watches`
 *   probes are polled each idle tick (the adapter throttles itself) so a
 *   host-side condition can pull the next pass forward instead of waiting out
 *   the interval
 * @param {Object} [wake] - who runs next out of turn (see wake.mjs); when set,
 *   it is checked every WAKE_POLL_MS and someone due ends the wait with 'wake'
 * @param {string} [runner] - this runner's name, for its stop file (claims.mjs)
 */
export async function idleWait(
	ms,
	teamDir,
	members,
	lastServedAt,
	cadences,
	getMembersWithWork,
	remote = null,
	adapters = {},
	wake = null,
	runner = MAIN,
) {
	const end = Date.now() + ms;
	let lastRemotePullAt = Date.now();
	while (Date.now() < end) {
		if (await checkStop(teamDir, runner)) return 'stop';

		// When paused, skip remote pull + work detection — just tick the idle
		// clock. The main loop will see .pause at the top of the next pass and
		// park there anyway.
		const paused = await checkPause(teamDir);

		if (
			!paused &&
			remote?.syncAdapter?.pull &&
			remote.intervalMs > 0 &&
			Date.now() - lastRemotePullAt >= remote.intervalMs
		) {
			try {
				await remote.syncAdapter.pull(remote.workDir);
			} catch {}
			lastRemotePullAt = Date.now();
		}

		if (!paused && adapters.watches) {
			for (const member of members) {
				await adapters.watches.poll(member.name).catch(() => {});
			}
		}

		if (!paused) {
			for (const priority of ['pressing', 'today']) {
				const cadence = cadences[priority] ?? 0;
				if (cadence && Date.now() - (lastServedAt[priority] ?? 0) < cadence) continue;
				if ((await getMembersWithWork(members, priority, teamDir)).length > 0) return 'work';
			}
		}
		const remaining = end - Date.now();
		const delay = Math.min(IDLE_POLL_MS, remaining);
		if (delay > 0 && (await sleepUnlessWoken(delay, teamDir, wake))) return 'wake';
	}
	return 'interval';
}

/** Sleep `ms`, checking `wake` every WAKE_POLL_MS. True if someone fell due (and not paused). */
async function sleepUnlessWoken(ms, teamDir, wake) {
	const end = Date.now() + ms;
	for (;;) {
		if (wake && !(await checkPause(teamDir)) && (await wake.pending())) return true;
		const left = end - Date.now();
		if (left <= 0) return false;
		await new Promise((r) => setTimeout(r, wake ? Math.min(WAKE_POLL_MS, left) : left));
	}
}
