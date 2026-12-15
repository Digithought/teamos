import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PRIORITY_ORDER } from './scheduler.mjs';
import { checkPause, checkStop } from './util.mjs';
import { WAKE_POLL_MS } from './wake.mjs';

const IDLE_POLL_MS = 30 * 1000;

export async function loadSchedulerState(logsDir) {
	try {
		const raw = await readFile(join(logsDir, 'scheduler-state.json'), 'utf-8');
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

export async function saveSchedulerState(logsDir, state) {
	const out = {
		lastServedAt: state.lastServedAt,
		lastServedMember: state.lastServedMember,
		vruntime: state.vruntime,
		lastClerkAt: state.lastClerkAt,
		lastEfficiencyAt: state.lastEfficiencyAt,
		wakeConsumed: state.wakeConsumed,
		updatedAt: new Date().toISOString(),
	};
	await writeFile(join(logsDir, 'scheduler-state.json'), `${JSON.stringify(out, null, '\t')}\n`, 'utf-8').catch(
		() => {},
	);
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
 * @param {Object} [wake] - host wake markers (see wake.mjs); when set, they
 *   are checked every WAKE_POLL_MS and a due one ends the wait with 'wake'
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
) {
	const end = Date.now() + ms;
	let lastRemotePullAt = Date.now();
	while (Date.now() < end) {
		if (await checkStop(teamDir)) return 'stop';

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

/** Sleep `ms`, checking host wake markers every WAKE_POLL_MS. True if one fell due (and not paused). */
async function sleepUnlessWoken(ms, teamDir, wake) {
	const end = Date.now() + ms;
	for (;;) {
		if (wake && !(await checkPause(teamDir)) && (await wake.pending())) return true;
		const left = end - Date.now();
		if (left <= 0) return false;
		await new Promise((r) => setTimeout(r, wake ? Math.min(WAKE_POLL_MS, left) : left));
	}
}
