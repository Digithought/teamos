/** Notes to a running agent, as `GET /api/members/:name/notes` gives them. See docs/running-notes.md. */

export interface RunningNote {
	id: string;
	from: string;
	text: string;
	sentAt: string;
	/** Sub-agents the member is waiting behind are asked to finish early. */
	wrapUp: boolean;
	status: 'waiting' | 'delivered' | 'undelivered';
	deliveredAt: string | null;
	/** What the agent was doing when it got the note: "after Bash". */
	during: string | null;
}

export interface MemberNotes {
	/** Null when no cycle is running and the last one got no notes. */
	run: { id: string; priority: string; startedAt: string; endedAt: string | null; live: boolean } | null;
	notes: RunningNote[];
	/** Notes that did not arrive in cycles before this one, within the last hour. */
	missed: RunningNote[];
}

/** How long the page keeps saying that a note never arrived, once the cycle is over. */
const SHOW_MISSED_MS = 60 * 60 * 1000;

/** The notes worth showing: all of a running cycle's, and for a while the ones that never arrived. */
export function visibleNotes({ run, notes, missed }: MemberNotes, now: number): RunningNote[] {
	if (!run) return [];
	if (run.live) return [...missed, ...notes];
	const recent = now - Date.parse(run.endedAt ?? run.startedAt) < SHOW_MISSED_MS;
	return [...missed, ...(recent ? notes.filter((n) => n.status === 'undelivered') : [])];
}
