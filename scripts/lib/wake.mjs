import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * The fast path: run a member next instead of when its turn comes.
 *
 * Normally new `pressing` work and a due event wait: the idle loop finds them
 * within IDLE_POLL_MS (30s), but mid-pass they wait until every member in the
 * running cycle has had its turn, and then for the scheduler to pick
 * `pressing`. That can be hours. Two things don't wait:
 *
 *   - a machine alert (a host wake marker, below);
 *   - an event its owner marked `onTime`, once due (docs/schedule.md).
 *
 * Either runs its member next:
 *   - idle: within WAKE_POLL_MS;
 *   - mid-pass: as soon as the member running now finishes (the rest of that
 *     cycle yields and is rescanned after). Nobody is interrupted.
 * Only the main loop does this; a lane takes work in the ordinary way.
 *
 * ── Host wake markers ──
 *
 * A system member (`type: "system"` in members.json, e.g. Monitor) is a
 * machine sender only the host writes as. After delivering one of its
 * messages, the host touches `<TEAMOS_WAKE_DIR>/<Member>`. A marker is fresh
 * while its mtime is newer than the last one the runner took. It counts only
 * if the member's inbox holds a message from a system member, so a marker
 * alone wakes nobody, and mail from anyone else never takes this path. A
 * marker that fails that check is used up and logged. After a marker wakes a
 * member, their next one waits WAKE_MIN_GAP_MS so an alert storm can't
 * monopolise the loop; until then their alerts are ordinary pressing mail.
 *
 * The runner never writes to the wake dir (it remembers the last mtime it
 * took, in scheduler state), so the host can mount it read-only: then no
 * agent can create a marker at all. Unset, there are no markers.
 *
 * ── On-time events ──
 *
 * Each occurrence wakes its owner once. The successful cycle that follows
 * clears it, as for any event (`acknowledgeDue`). After a failed one it is
 * still due, and wakes them again once WAKE_MIN_GAP_MS has passed. An
 * occurrence that falls due while its owner is running is not served by that
 * cycle, so it wakes them when the cycle ends.
 */

export const WAKE_POLL_MS = 5 * 1000;
export const WAKE_MIN_GAP_MS = 10 * 60 * 1000;

/**
 * @param {Object} opts
 * @param {string|null|undefined} opts.wakeDir — TEAMOS_WAKE_DIR; falsy: no host markers
 * @param {string} opts.teamDir
 * @param {Array<{name: string}>} opts.members — the members this runner cycles
 * @param {{ listInbox: (member: string) => Promise<Array<{from: string}>> }} opts.messaging
 * @param {{ listEvents: (member: string, now: Date) => Promise<Array<{id: string, time: string, isDue: boolean, onTime?: boolean}>> }} [opts.schedule] — absent: no on-time events
 * @param {(member: string) => Promise<unknown>} [opts.isBusy] — another runner has the member; what would wake them waits, unused
 * @param {Record<string, number>} opts.consumed — member → mtime of the last marker taken (persisted by the caller)
 * @returns {null | { pending: () => Promise<boolean>, take: () => Promise<Array<{name: string}>> }}
 */
export function createWake({ wakeDir, teamDir, members, messaging, schedule, consumed, isBusy = async () => false, now = () => Date.now(), log = console.log }) {
	if (!wakeDir && !schedule) return null;
	const markerWakeAt = {};
	/** Occurrence (event id and time) → when it last woke its owner. */
	const eventWakeAt = new Map();
	const gapPassed = (at) => now() - (at ?? 0) >= WAKE_MIN_GAP_MS;

	async function systemSenders() {
		try {
			const manifest = JSON.parse(await readFile(join(teamDir, 'members.json'), 'utf-8'));
			return new Set((manifest.members ?? []).filter((m) => m?.type === 'system').map((m) => m.name));
		} catch {
			return new Set();
		}
	}

	/** Members with a fresh, valid marker whose gap has passed: `{ member, use }`. */
	async function markersDue() {
		if (!wakeDir) return [];
		const fresh = [];
		for (const member of members) {
			const mtime = await stat(join(wakeDir, member.name)).then(
				(s) => s.mtimeMs,
				() => 0,
			);
			if (mtime > (consumed[member.name] ?? 0) && !(await isBusy(member.name))) fresh.push({ member, mtime });
		}
		if (fresh.length === 0) return [];
		const system = await systemSenders();
		const out = [];
		for (const { member, mtime } of fresh) {
			const inbox = await messaging.listInbox(member.name).catch(() => []);
			if (!inbox.some((m) => system.has(m.from))) {
				consumed[member.name] = mtime;
				log(`[runner] Wake marker for ${member.name} ignored: no message from a system member in the inbox.`);
				continue;
			}
			if (!gapPassed(markerWakeAt[member.name])) continue;
			const use = () => {
				consumed[member.name] = mtime;
				markerWakeAt[member.name] = now();
			};
			out.push({ member, use });
		}
		return out;
	}

	/** Members with an on-time event that is due and hasn't just woken them: `{ member, use }`, longest due first. */
	async function eventsDue() {
		if (!schedule) return [];
		const out = [];
		for (const member of members) {
			const events = await schedule.listEvents(member.name, new Date(now())).catch(() => []);
			const due = events.filter((e) => e.onTime && e.isDue).map((e) => ({ key: `${e.id} ${e.time}`, time: e.time }));
			const ready = due.filter(({ key }) => gapPassed(eventWakeAt.get(key)));
			if (ready.length === 0 || (await isBusy(member.name))) continue;
			// One cycle serves everything that is due.
			const use = () => {
				for (const { key } of due) eventWakeAt.set(key, now());
			};
			out.push({ member, use, since: ready.map((e) => e.time).sort()[0] });
		}
		return out.sort((a, b) => a.since.localeCompare(b.since));
	}

	return {
		/** True when a member should run now. */
		async pending() {
			return (await markersDue()).length > 0 || (await eventsDue()).length > 0;
		},
		/** The members to run now, alerts first; what woke them is used up. */
		async take() {
			const ready = [...(await markersDue()), ...(await eventsDue())];
			for (const w of ready) w.use();
			return [...new Set(ready.map((w) => w.member))];
		},
	};
}
