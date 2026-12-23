import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Host wake markers: run a member promptly when a machine alert reaches them.
 *
 * Normally a new To-addressed message is `pressing` work: the idle loop finds
 * it within IDLE_POLL_MS (30s), but mid-pass it waits until every member in
 * the running cycle has had its turn, and then for the scheduler to pick
 * `pressing`. That can be the better part of an hour.
 *
 * A system member (`type: "system"` in members.json, e.g. Monitor) is a
 * machine sender only the host writes as. After delivering one of its
 * messages, the host touches `<TEAMOS_WAKE_DIR>/<Member>`. A marker is fresh
 * while its mtime is newer than the last one the runner took; the runner
 * then runs that member next:
 *   - idle: within WAKE_POLL_MS;
 *   - mid-pass: as soon as the member running now finishes (the rest of that
 *     cycle yields and is rescanned after).
 * A fresh marker counts only if the member's inbox holds a message from a
 * system member, so a marker alone wakes nobody, and mail from anyone else
 * never takes this path. A marker that fails that check is used up and
 * logged. After a wake, the same member's next wake waits WAKE_MIN_GAP_MS so
 * an alert storm can't monopolise the loop; until then its alerts are
 * ordinary pressing mail.
 *
 * The runner never writes to the wake dir (it remembers the last mtime it
 * took, in scheduler state), so the host can mount it read-only: then no
 * agent can create a marker at all. Unset, the fast path is off.
 */

export const WAKE_POLL_MS = 5 * 1000;
export const WAKE_MIN_GAP_MS = 10 * 60 * 1000;

/**
 * @param {Object} opts
 * @param {string|null|undefined} opts.wakeDir — TEAMOS_WAKE_DIR; falsy disables the fast path
 * @param {string} opts.teamDir
 * @param {Array<{name: string}>} opts.members — the members this runner cycles
 * @param {{ listInbox: (member: string) => Promise<Array<{from: string}>> }} opts.messaging
 * @param {(member: string) => Promise<unknown>} [opts.isBusy] — another runner has the member; its marker waits, unused
 * @param {Record<string, number>} opts.consumed — member → mtime of the last marker taken (persisted by the caller)
 * @returns {null | { pending: () => Promise<boolean>, take: () => Promise<Array<{name: string}>> }}
 */
export function createWake({ wakeDir, teamDir, members, messaging, consumed, isBusy = async () => false, now = () => Date.now(), log = console.log }) {
	if (!wakeDir) return null;
	const lastWakeAt = {};

	async function systemSenders() {
		try {
			const manifest = JSON.parse(await readFile(join(teamDir, 'members.json'), 'utf-8'));
			return new Set((manifest.members ?? []).filter((m) => m?.type === 'system').map((m) => m.name));
		} catch {
			return new Set();
		}
	}

	/** Members with a fresh, valid marker whose gap has passed, with the marker mtime. */
	async function due() {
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
		for (const w of fresh) {
			const inbox = await messaging.listInbox(w.member.name).catch(() => []);
			if (!inbox.some((m) => system.has(m.from))) {
				consumed[w.member.name] = w.mtime;
				log(`[runner] Wake marker for ${w.member.name} ignored: no message from a system member in the inbox.`);
				continue;
			}
			if (now() - (lastWakeAt[w.member.name] ?? 0) >= WAKE_MIN_GAP_MS) out.push(w);
		}
		return out;
	}

	return {
		/** True when a member should run now. */
		async pending() {
			return (await due()).length > 0;
		},
		/** The members to run now; their markers are used up. */
		async take() {
			const ready = await due();
			for (const w of ready) {
				consumed[w.member.name] = w.mtime;
				lastWakeAt[w.member.name] = now();
			}
			return ready.map((w) => w.member);
		},
	};
}
