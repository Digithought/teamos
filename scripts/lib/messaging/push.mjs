import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { lockState, replaceFile } from '../lock.mjs';

/**
 * Phone push for urgent questions.
 *
 * When a task with `urgent: true` is assigned to the human named by
 * TEAMOS_PUSH_MEMBER (default "Nate"), send one ntfy notification: an HTTP
 * POST to the topic URL held in the file named by TEAMOS_PUSH_URL_FILE. The
 * body is the title alone (never the description), with a click link to the
 * dashboard's My tasks view when TEAMOS_DASHBOARD_URL is set.
 *
 * The topic URL is a secret: it is read at send time, used for the request,
 * and never logged, stored or put on a command line. Outcomes go to
 * team/.logs/push.log as `<time> <outcome> <task id>`.
 *
 * At most RATE_LIMIT pushes per RATE_WINDOW_MS, counted in
 * team/.logs/push/state.json so the MCP servers, chat sessions and dashboard
 * (each its own process) share one budget. Excess pushes are logged and
 * dropped: the task still waits in the human's list.
 */

export const RATE_LIMIT = 6;
export const RATE_WINDOW_MS = 60 * 60 * 1000;
export const MAX_SUBJECT = 120;
const TIMEOUT_MS = 10_000;

export function pushBody(subject) {
	const line = String(subject ?? '')
		.replace(/[\r\n]+/g, ' ')
		.trim();
	return line.length > MAX_SUBJECT ? `${line.slice(0, MAX_SUBJECT - 1)}…` : line;
}

function readState(path) {
	try {
		const data = JSON.parse(readFileSync(path, 'utf-8'));
		return { sent: Array.isArray(data.sent) ? data.sent.filter(Number.isFinite) : [], unconfigured: !!data.unconfigured };
	} catch {
		return { sent: [], unconfigured: false };
	}
}

const writeState = (path, state) => replaceFile(path, `${JSON.stringify(state)}\n`);

/**
 * Page the push member about `msg`, an urgent question put to them, given in
 * the shape of the message it once was (`subject`, `ask: 'decide'`, `to`).
 * Never throws. Returns the outcome, for tests and callers that care:
 * 'skipped' (not for push), 'unconfigured', 'rate-limited', 'sent' or 'failed'.
 *
 * @param {string} teamDir
 * @param {{ id: string, subject?: string, ask?: string, urgent?: boolean, to?: string[], cc?: string[] }} msg
 * @param {{ env?: Object, fetchImpl?: typeof fetch, now?: number }} [deps]
 */
export async function notifyUrgent(teamDir, msg, { env = process.env, fetchImpl = globalThis.fetch, now = Date.now() } = {}) {
	const member = env.TEAMOS_PUSH_MEMBER || 'Nate';
	if (!msg?.urgent || msg.ask !== 'decide') return 'skipped';
	if (![...(msg.to ?? []), ...(msg.cc ?? [])].includes(member)) return 'skipped';

	const logsDir = join(teamDir, '.logs');
	const stateDir = join(logsDir, 'push');
	const statePath = join(stateDir, 'state.json');
	const log = (outcome) => {
		try {
			appendFileSync(join(logsDir, 'push.log'), `${new Date(now).toISOString()} ${outcome} ${msg.id}\n`, 'utf-8');
		} catch {
			/* logging must not break a send */
		}
	};

	try {
		mkdirSync(stateDir, { recursive: true });
	} catch {
		return 'failed';
	}

	let url = '';
	const file = env.TEAMOS_PUSH_URL_FILE;
	if (file) {
		try {
			url = readFileSync(file, 'utf-8').trim();
		} catch {
			url = '';
		}
	}
	// Counted before sending, and under a lock, so concurrent senders in other processes share one budget.
	const refused = await lockState(teamDir, 'push', async () => {
		const state = readState(statePath);
		if (!/^https?:\/\/\S+$/.test(url)) {
			// Say so once, not on every urgent task, until a URL turns up.
			if (!state.unconfigured) {
				log(file ? 'unconfigured (push URL file missing, unreadable or not a URL)' : 'unconfigured (TEAMOS_PUSH_URL_FILE not set)');
				await writeState(statePath, { ...state, unconfigured: true });
			}
			return 'unconfigured';
		}
		const recent = state.sent.filter((t) => now - t < RATE_WINDOW_MS);
		if (recent.length >= RATE_LIMIT) {
			log(`rate-limited (${recent.length} in the last hour)`);
			await writeState(statePath, { sent: recent, unconfigured: false });
			return 'rate-limited';
		}
		await writeState(statePath, { sent: [...recent, now], unconfigured: false });
		return null;
	}).catch(() => 'failed');
	if (refused) return refused;

	const headers = { 'Content-Type': 'text/plain; charset=utf-8', Title: 'Urgent: a decision needs you', Priority: 'high' };
	const dashboard = (env.TEAMOS_DASHBOARD_URL || '').trim().replace(/\/+$/, '');
	if (/^https?:\/\/\S+$/.test(dashboard)) headers.Click = `${dashboard}/#/tasks`;

	try {
		const res = await fetchImpl(url, {
			method: 'POST',
			headers,
			body: pushBody(msg.subject),
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
		if (!res.ok) {
			log(`failed (HTTP ${res.status})`);
			return 'failed';
		}
		log('sent');
		return 'sent';
	} catch (err) {
		// Only a code: an error message could carry the URL.
		log(`failed (${err?.cause?.code || err?.name || 'error'})`);
		return 'failed';
	}
}
