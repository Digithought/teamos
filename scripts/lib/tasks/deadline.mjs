/**
 * What happens to a question nobody answers: `default` says what the asker will
 * do, `defaultBy` when. Tasks carry both; so do stored `ask: decide` messages
 * from before questions were tasks.
 */

/** Longest `default` accepted. It is a one-line summary; the reasoning goes in the body. */
export const MAX_DEFAULT_LENGTH = 300;

const ISO_DATE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

/** A value that must stay on one line (a title, a default, a frontmatter field). */
export function oneLine(value) {
	return String(value ?? '')
		.replace(/[\r\n]+/g, ' ')
		.trim();
}

/**
 * The moment a `defaultBy` passes, in ms. A bare date runs to the end of that
 * day, UTC. NaN when it isn't an ISO date.
 */
export function defaultDeadline(defaultBy) {
	if (typeof defaultBy !== 'string' || !ISO_DATE.test(defaultBy.trim())) return Number.NaN;
	const v = defaultBy.trim();
	return Date.parse(v.length === 10 ? `${v}T23:59:59.999Z` : v);
}

/** True once an item's `defaultBy` has passed and its default may go ahead. */
export function isOverdue(item, now = Date.now()) {
	const deadline = defaultDeadline(item?.defaultBy);
	return Number.isFinite(deadline) && now > deadline;
}

/**
 * Check a new question's `default` and `defaultBy`, both given as one-line
 * strings or undefined. Calls `fail(text)`, which must throw, on the first
 * problem. `what` names the thing that needs them.
 */
export function checkDefault({ default: fallback, defaultBy }, what, fail) {
	if (!fallback) {
		fail(`${what} needs \`default\`: one line saying what you will do if there is no answer. Silence means the default goes ahead, so nobody waits.`);
	}
	if (fallback.length > MAX_DEFAULT_LENGTH) {
		fail(`\`default\` is ${fallback.length} characters; keep it to one line (${MAX_DEFAULT_LENGTH} at most) and put the reasoning in the description.`);
	}
	if (!defaultBy) {
		fail(`${what} needs \`defaultBy\`: an ISO date (e.g. "2026-11-20") after which the default goes ahead if there is no answer.`);
	}
	const deadline = defaultDeadline(defaultBy);
	if (!Number.isFinite(deadline)) {
		fail(`\`defaultBy\` must be an ISO date such as "2026-11-20" or "2026-11-20T17:00:00Z", not ${JSON.stringify(defaultBy)}.`);
	}
	if (deadline <= Date.now()) {
		fail(`\`defaultBy\` ${defaultBy} has already passed. Give them a real chance to answer: pick a date in the future.`);
	}
}
