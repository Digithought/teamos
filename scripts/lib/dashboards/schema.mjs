/**
 * What a dashboard and its panels may contain, and how a panel's props bind to
 * feed data. Pure functions: the MCP tools check what a member writes with
 * them, and the dashboard checks what it is about to draw with the same rules
 * once the feed data is in.
 *
 * Two strictnesses. What a member writes is `strict`: an unknown prop is an
 * error, because it is nearly always a typo. Data from a feed isn't: it may
 * carry fields no panel uses.
 */

import { isName, MAX_NAME } from './files.mjs';

export const STATUSES = ['ok', 'watch', 'trouble'];
/** A project, list row or timeline entry can also be finished or waiting. */
export const ITEM_STATUSES = [...STATUSES, 'done', 'paused'];
export const CHART_KINDS = ['line', 'bar', 'spark'];
/** The chart palette has eight validated hues and never repeats one. */
export const MAX_SERIES = 8;
const MAX_ERRORS = 8;

// ─── Bindings ────────────────────────────────────────────────────────────────

/** Worst last. `done` and `paused` say nothing is wrong, so they rank with `ok`. */
const RANK = { ok: 0, done: 0, paused: 0, watch: 1, trouble: 2 };

export function worstStatus(statuses) {
	return statuses.reduce((worst, s) => (RANK[s] > RANK[worst] ? s : worst), 'ok');
}

/**
 * `{ "$feed": "usage", "path": "accounts.0.pct" }` anywhere in a panel's props.
 * When the path leads to a list of objects, `map` renames each row's fields to
 * the props the panel wants: `"map": { "label": "account", "value": "usedPct" }`.
 */
export function isBinding(value) {
	return isObject(value) && Object.hasOwn(value, '$feed');
}

/** `{ "$worst": ["usage", "server"] }`: a status that follows the worst of several feeds. */
export function isWorst(value) {
	return isObject(value) && Object.hasOwn(value, '$worst');
}

function isObject(value) {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** What a `$worst` entry reads: a bare feed name means that feed's own `status`. */
function worstEntry(entry) {
	return typeof entry === 'string' ? { $feed: entry, path: 'status' } : entry;
}

/** Feed names bound anywhere inside `value`, in order of appearance. */
export function boundFeeds(value, found = new Set()) {
	if (isWorst(value) && Array.isArray(value.$worst)) {
		for (const entry of value.$worst) boundFeeds(worstEntry(entry), found);
	} else if (isBinding(value)) {
		if (typeof value.$feed === 'string') found.add(value.$feed);
	} else if (Array.isArray(value)) {
		for (const v of value) boundFeeds(v, found);
	} else if (isObject(value)) {
		for (const v of Object.values(value)) boundFeeds(v, found);
	}
	return found;
}

/** Look up a dotted path. Own properties only, so `constructor` finds nothing. */
export function lookup(data, path) {
	if (path === undefined || path === '') return data;
	let at = data;
	for (const key of String(path).split('.')) {
		if (at === null || typeof at !== 'object' || !Object.hasOwn(at, key)) return undefined;
		at = at[key];
	}
	return at;
}

const isBlank = (v) => v === undefined || v === null || v === '';

/**
 * One row, with `map`'s props filled from the fields it names. A list of fields
 * is joined with " · ", skipping blanks. Fields already carrying the right name
 * come along unmapped.
 */
function mapRow(row, map) {
	if (!isObject(row)) return row;
	const out = { ...row };
	for (const [prop, from] of Object.entries(map)) {
		const value = Array.isArray(from)
			? from.map((f) => lookup(row, f)).filter((v) => !isBlank(v)).join(' · ')
			: lookup(row, from);
		if (isBlank(value)) delete out[prop];
		else out[prop] = value;
	}
	return out;
}

/** Only the web: what a link that arrives in feed data may be. */
export function isWebUrl(url) {
	if (typeof url !== 'string' || url.length > 2000) return false;
	try {
		return ['http:', 'https:'].includes(new URL(url).protocol);
	} catch {
		return false;
	}
}

/** Feed data with any `url` that isn't http(s) taken out: the row stays, the link goes. */
function dropBadLinks(value, key) {
	if (key === 'url' && !isWebUrl(value)) return undefined;
	if (Array.isArray(value)) return value.map((v) => dropBadLinks(v));
	if (!isObject(value)) return value;
	return Object.fromEntries(
		Object.entries(value)
			.map(([k, v]) => [k, dropBadLinks(v, k)])
			.filter(([, v]) => v !== undefined),
	);
}

/**
 * Replace every binding in `value` with its feed data. `feedValue(name)` gives
 * a feed's last good value, or undefined. A binding that finds nothing is
 * dropped and named in `missing`.
 */
export function resolveBindings(value, feedValue, missing = [], key = undefined) {
	if (isBinding(value)) {
		const data = feedValue(value.$feed);
		if (data === undefined) {
			missing.push(`feed "${value.$feed}" has no data yet`);
			return undefined;
		}
		let found = lookup(data, value.path);
		if (found === undefined) {
			missing.push(`feed "${value.$feed}" has nothing at "${value.path}"`);
			return undefined;
		}
		if (value.map) found = Array.isArray(found) ? found.map((row) => mapRow(row, value.map)) : mapRow(found, value.map);
		return dropBadLinks(found, key);
	}
	if (Array.isArray(value)) return value.map((v) => resolveBindings(v, feedValue, missing)).filter((v) => v !== undefined);
	if (isObject(value)) {
		return Object.fromEntries(
			Object.entries(value)
				.map(([k, v]) => [k, resolveBindings(v, feedValue, missing, k)])
				.filter(([, v]) => v !== undefined),
		);
	}
	return value;
}

/**
 * Work out a status that may be written, bound, or `$worst`. Returns
 * `{ status, because }`, where `because` names what makes it other than ok.
 *
 * A feed with no usable status, or one that has gone stale, counts as `watch`:
 * "I can't tell" must not look like "all well". `isStale(feed)` says which.
 */
export function resolveStatus(value, feedValue, isStale = () => false) {
	if (value === undefined) return { status: undefined, because: [] };
	if (!isWorst(value) && !isBinding(value)) return { status: value, because: [] };
	const because = [];
	const statuses = (isWorst(value) ? value.$worst : [value]).map(worstEntry).map((binding) => {
		const data = feedValue(binding.$feed);
		let status = data === undefined ? undefined : lookup(data, binding.path);
		let why = binding.$feed;
		if (!ITEM_STATUSES.includes(status)) {
			status = 'watch';
			why = `${binding.$feed} (${data === undefined ? 'no data' : 'no status'})`;
		} else if (RANK[status] < RANK.watch && isStale(binding.$feed)) {
			status = 'watch';
			why = `${binding.$feed} (out of date)`;
		}
		if (RANK[status] > 0) because.push({ why, status });
		return status;
	});
	const status = worstStatus(statuses);
	return { status, because: because.filter((b) => b.status === status).map((b) => b.why) };
}

// ─── Checks ──────────────────────────────────────────────────────────────────
//
// A check is (value, path, ctx) → void, reporting through ctx.fail(path, why).

function show(value) {
	const text = JSON.stringify(value) ?? String(value);
	return text.length > 60 ? `${text.slice(0, 57)}...` : text;
}

const text =
	(max = 500) =>
	(v, path, ctx) => {
		if (typeof v !== 'string') ctx.fail(path, `must be text, got ${show(v)}`);
		else if (v.length > max) ctx.fail(path, `is ${v.length} characters; the limit is ${max}`);
	};

const number = (v, path, ctx) => {
	if (typeof v !== 'number' || !Number.isFinite(v)) ctx.fail(path, `must be a number, got ${show(v)}`);
};

const scalar = (v, path, ctx) => {
	if (typeof v === 'string') text(200)(v, path, ctx);
	else if (typeof v !== 'number' && typeof v !== 'boolean') ctx.fail(path, `must be text or a number, got ${show(v)}`);
};

const cell = (v, path, ctx) => {
	if (v !== null) scalar(v, path, ctx);
};

const oneOf = (options) => (v, path, ctx) => {
	if (!options.includes(v)) ctx.fail(path, `must be one of ${options.join(', ')}; got ${show(v)}`);
};

const date = (v, path, ctx) => {
	if (typeof v !== 'string' || Number.isNaN(Date.parse(v))) ctx.fail(path, `must be an ISO date, got ${show(v)}`);
};

/** A link a member may write: the web, or a page of this dashboard. Never `javascript:`. */
export function isSafeUrl(url) {
	return isWebUrl(url) || (typeof url === 'string' && url.length <= 2000 && url.startsWith('#/'));
}

const url = (v, path, ctx) => {
	if (!isSafeUrl(v)) ctx.fail(path, `must be an http(s) or "#/..." link, got ${show(v)}`);
};

/** Let a binding stand in for `check` while the feed data isn't in. */
const bindable = (check) => (v, path, ctx) => {
	if (ctx.bindings && isBinding(v)) checkBinding(v, path, ctx);
	else check(v, path, ctx);
};

function checkBinding(v, path, ctx) {
	if (!isName(v.$feed)) ctx.fail(path, `$feed must name a feed (lowercase letters, digits, "-"), got ${show(v.$feed)}`);
	if (v.path !== undefined && typeof v.path !== 'string') ctx.fail(path, 'path must be text like "accounts.0.pct"');
	if (v.map !== undefined) {
		const isField = (f) => typeof f === 'string' && f !== '';
		const ok =
			isObject(v.map) &&
			Object.values(v.map).every((from) => isField(from) || (Array.isArray(from) && from.length > 0 && from.every(isField)));
		if (!ok) ctx.fail(path, 'map must be an object of prop: "field", or prop: ["field", "field"] to join several');
	}
	for (const key of Object.keys(v)) {
		if (!['$feed', 'path', 'map'].includes(key)) ctx.fail(path, `a binding has only "$feed", "path" and "map", not "${key}"`);
	}
}

/** A status that may also follow feeds: a binding, or `{ "$worst": [...] }`. */
const statusOf = (options) => (v, path, ctx) => {
	if (!ctx.bindings || !isWorst(v)) return bindable(oneOf(options))(v, path, ctx);
	if (Object.keys(v).length > 1) ctx.fail(path, 'takes "$worst" on its own');
	if (!Array.isArray(v.$worst) || v.$worst.length === 0 || v.$worst.length > 20) {
		return ctx.fail(path, '$worst must be a list of 1 to 20 feed names, or bindings to a status');
	}
	v.$worst.forEach((entry, i) => {
		const at = `${path}.$worst[${i}]`;
		if (typeof entry !== 'string' && !isBinding(entry)) ctx.fail(at, `must be a feed name or a binding, got ${show(entry)}`);
		else checkBinding(worstEntry(entry), at, ctx);
	});
};

const listOf =
	(check, { max = 200, min = 0 } = {}) =>
	(v, path, ctx) => {
		if (!Array.isArray(v)) return ctx.fail(path, `must be a list, got ${show(v)}`);
		if (v.length > max) return ctx.fail(path, `has ${v.length} entries; the limit is ${max}`);
		if (v.length < min) return ctx.fail(path, `needs at least ${min}`);
		v.forEach((item, i) => bindable(check)(item, `${path}[${i}]`, ctx));
	};

const shape =
	(required, optional = {}) =>
	(v, path, ctx) => {
		if (v === null || typeof v !== 'object' || Array.isArray(v)) return ctx.fail(path, `must be an object, got ${show(v)}`);
		const at = (key) => (path ? `${path}.${key}` : key);
		for (const [key, check] of Object.entries(required)) {
			if (!Object.hasOwn(v, key)) ctx.fail(at(key), 'is required');
			else bindable(check)(v[key], at(key), ctx);
		}
		for (const [key, check] of Object.entries(optional)) {
			// A feed says "nothing here" with null or "" as often as by leaving it out.
			if (Object.hasOwn(v, key) && !(isBlank(v[key]) && !ctx.strict)) bindable(check)(v[key], at(key), ctx);
		}
		if (!ctx.strict) return;
		const known = [...Object.keys(required), ...Object.keys(optional)];
		for (const key of Object.keys(v)) {
			if (!known.includes(key)) ctx.fail(at(key), `is not a known field (known: ${known.join(', ')})`);
		}
	};

const either = (test, a, b) => (v, path, ctx) => (test(v) ? a : b)(v, path, ctx);
const isString = (v) => typeof v === 'string';

// ─── Panel types ─────────────────────────────────────────────────────────────

const REF = shape({ label: text(120), url });
const PROJECT = {
	summary: text(2000),
	next: text(1000),
	status: oneOf(ITEM_STATUSES),
	stage: text(60),
	refs: listOf(REF, { max: 12 }),
};

const THRESHOLDS = { warnAt: number, troubleAt: number };

/** Each type's props, and `list`: the prop a feed that prints a bare list fills. */
export const PANEL_TYPES = {
	stats: {
		list: 'items',
		required: {
			items: listOf(
				shape(
					{ label: text(80), value: scalar },
					{ unit: text(20), delta: scalar, status: oneOf(ITEM_STATUSES), note: text(200), trend: listOf(number, { max: 200 }) },
				),
				{ max: 24 },
			),
		},
	},
	meter: {
		list: 'items',
		required: {
			items: listOf(
				shape(
					{ label: text(80), value: number },
					{
						detail: text(200),
						pace: text(60),
						max: number,
						unit: text(20),
						note: text(200),
						resets: date,
						status: oneOf(ITEM_STATUSES),
						...THRESHOLDS,
					},
				),
				{ max: 40 },
			),
		},
		optional: { max: number, unit: text(20), ...THRESHOLDS },
	},
	project: { required: { title: text(120) }, optional: PROJECT },
	projects: {
		list: 'items',
		required: { items: listOf(shape({ title: text(120) }, { ...PROJECT, updated: date }), { max: 60 }) },
	},
	list: {
		list: 'items',
		required: {
			items: listOf(
				either(
					isString,
					text(1000),
					shape(
						{ title: text(1000) },
						{ tag: text(60), note: text(500), status: oneOf(ITEM_STATUSES), url, at: date, age: text(40) },
					),
				),
			),
		},
		optional: { empty: text(200) },
	},
	table: {
		list: 'rows',
		required: {
			columns: listOf(
				either(
					isString,
					text(80),
					shape({ key: text(80) }, { label: text(80), align: oneOf(['left', 'right']), format: oneOf(['number', 'ago', 'status']) }),
				),
				{ max: 12, min: 1 },
			),
			rows: listOf(
				(v, path, ctx) => {
					if (Array.isArray(v)) return listOf(cell, { max: 12 })(v, path, ctx);
					if (v === null || typeof v !== 'object') return ctx.fail(path, `must be a list or an object, got ${show(v)}`);
				},
				{ max: 500 },
			),
		},
		optional: { empty: text(200) },
	},
	chart: {
		list: 'series',
		required: {
			kind: oneOf(CHART_KINDS),
			series: listOf(
				shape({ name: text(80), values: listOf((v, p, ctx) => v !== null && number(v, p, ctx), { max: 1000, min: 1 }) }),
				{ max: MAX_SERIES, min: 1 },
			),
		},
		optional: { x: listOf(scalar, { max: 1000 }), unit: text(20) },
	},
	timeline: {
		list: 'items',
		required: {
			items: listOf(
				shape({ at: date, title: text(300) }, { note: text(500), status: oneOf(ITEM_STATUSES), url }),
			),
		},
		optional: { empty: text(200) },
	},
	markdown: { list: null, required: { text: text(40000) } },
	links: { list: 'items', required: { items: listOf(shape({ label: text(120), url }, { note: text(300) }), { max: 60 }) } },
};

/** Fields every panel has, whatever its type. The rest are the type's props. */
const COMMON = {
	feed: (v, path, ctx) => {
		if (!isName(v)) ctx.fail(path, `must name a feed (lowercase letters, digits, "-"), got ${show(v)}`);
	},
	width: oneOf(['full', 'normal']),
	/** A line under the title. */
	note: text(500),
	/** Marks the whole panel: a coloured edge and a label when it isn't ok. */
	status: statusOf(ITEM_STATUSES),
	/** A count beside the title, hidden when it's 0 or blank. */
	badge: scalar,
};
/** The common fields that may bind to a feed. */
const COMMON_BOUND = ['title', 'note', 'status', 'badge'];
const CUSTOM = {
	feeds: listOf(COMMON.feed, { max: 12 }),
	height: (v, path, ctx) => {
		if (typeof v !== 'number' || v < 20 || v > 4000) ctx.fail(path, `must be a height in pixels, 20 to 4000, got ${show(v)}`);
	},
};

/** Every prop a built-in or custom panel may have, less a custom component's own. The `set_panel` tool names them all. */
export const PANEL_PROPS = [
	...new Set([
		'title',
		...Object.values(PANEL_TYPES).flatMap((def) => [...Object.keys(def.required), ...Object.keys(def.optional ?? {})]),
		...Object.keys(COMMON),
		...Object.keys(CUSTOM),
	]),
];

/** The component a `custom:<name>` type names, or null for a built-in type. */
export function componentOf(type) {
	return typeof type === 'string' && type.startsWith('custom:') ? type.slice('custom:'.length) : null;
}

function check(run, ctxOptions) {
	const errors = [];
	run({ ...ctxOptions, fail: (path, why) => errors.push(path ? `${path} ${why}` : why) });
	return errors.length > MAX_ERRORS
		? [...errors.slice(0, MAX_ERRORS), `...and ${errors.length - MAX_ERRORS} more`]
		: errors;
}

function typeError(type) {
	return `type must be one of ${Object.keys(PANEL_TYPES).join(', ')}, or "custom:<component>"; got ${show(type)}`;
}

/**
 * A tool call's props, with any that arrived as JSON text turned back into what
 * they say. An MCP client may send a list, a binding or a number as text when
 * the tool's schema doesn't give its type.
 *
 * Text stays text wherever the prop takes text, so a title of "2026" is safe.
 * The exception is a whole binding, which nobody means to show. A prop with no
 * check (a component's own) is only read as JSON if it is a list or an object.
 */
function readSent(props, checks) {
	return Object.fromEntries(
		Object.entries(props).map(([key, value]) => [key, readSentValue(value, Object.hasOwn(checks, key) ? checks[key] : null, key)]),
	);
}

function readSentValue(value, run, key) {
	if (typeof value !== 'string') return value;
	let parsed;
	try {
		parsed = JSON.parse(value);
	} catch {
		return value;
	}
	if (parsed === null || typeof parsed === 'string') return value;
	if (isBinding(parsed) || isWorst(parsed)) return parsed;
	if (!run) return typeof parsed === 'object' ? parsed : value;
	return check((ctx) => run(value, key, ctx), { strict: true, bindings: true }).length > 0 ? parsed : value;
}

export function readSentPanel(panel) {
	const def = Object.hasOwn(PANEL_TYPES, panel.type) ? PANEL_TYPES[panel.type] : null;
	const own = def ? { ...def.required, ...def.optional } : CUSTOM;
	return readSent(panel, { title: text(120), ...COMMON, ...own });
}

export function readSentDashboard(dashboard) {
	return readSent(dashboard, DASHBOARD_FIELDS);
}

/** Problems with a panel as written (bindings still in place). Empty when it's fine. */
export function validatePanel(panel) {
	if (panel === null || typeof panel !== 'object' || Array.isArray(panel)) return ['a panel must be a JSON object'];
	const component = componentOf(panel.type);
	if (component !== null) {
		if (!isName(component)) return [`type "custom:<component>" needs a valid component name, got ${show(panel.type)}`];
		return check(
			(ctx) => {
				const own = { title: text(120), ...COMMON, ...CUSTOM };
				for (const [key, value] of Object.entries(panel)) {
					if (Object.hasOwn(own, key)) (COMMON_BOUND.includes(key) ? bindable(own[key]) : own[key])(value, key, ctx);
				}
				for (const name of boundFeeds(panel)) if (!isName(name)) ctx.fail('$feed', `must name a feed, got ${show(name)}`);
			},
			{ strict: true, bindings: true },
		);
	}
	if (typeof panel.type !== 'string' || !Object.hasOwn(PANEL_TYPES, panel.type)) return [typeError(panel.type)];
	const def = PANEL_TYPES[panel.type];
	// With `feed` set, the feed may supply any prop, so none is required yet.
	const required = panel.feed === undefined ? def.required : {};
	const optional = {
		type: () => {},
		title: text(120),
		...(panel.feed === undefined ? {} : def.required),
		...def.optional,
		...COMMON,
	};
	return check(shapeRun(required, optional, panel), { strict: true, bindings: true });
}

const shapeRun = (required, optional, value) => (ctx) => shape(required, optional)(value, '', ctx);

/** Problems with a built-in panel's props once feed data is in. */
export function validateProps(type, props) {
	const def = PANEL_TYPES[type];
	return check(shapeRun(def.required, { ...def.optional, title: text(120), note: text(500), badge: scalar, status: oneOf(ITEM_STATUSES) }, props), {
		strict: false,
		bindings: false,
	});
}

/** Problems with a custom panel's title, note and badge once feed data is in. Its other props are its own. */
export function validateCustomProps({ title, note, badge }) {
	const props = Object.fromEntries(Object.entries({ title, note, badge }).filter(([, v]) => v !== undefined));
	return check(shapeRun({}, { title: text(120), note: text(500), badge: scalar }, props), { strict: false, bindings: false });
}

/**
 * Lay a panel's `feed` under its written props: a feed that prints an object
 * supplies props of the same names, one that prints a list supplies the
 * type's list. What the member wrote wins.
 */
export function mergeFeed(type, props, raw) {
	const data = dropBadLinks(raw);
	if (Array.isArray(data)) {
		const key = PANEL_TYPES[type].list;
		return key ? { [key]: data, ...props } : props;
	}
	if (data === null || typeof data !== 'object') return props;
	return { ...data, ...props };
}

// ─── dashboard.json ──────────────────────────────────────────────────────────

const DASHBOARD_FIELDS = {
	headline: text(300),
	status: statusOf(STATUSES),
	layout: (v, path, ctx) => {
		if (!Array.isArray(v)) return ctx.fail(path, `must be a list of sections, got ${show(v)}`);
		if (v.length > 30) return ctx.fail(path, `has ${v.length} sections; the limit is 30`);
		const seen = new Set();
		v.forEach((section, i) => {
			const at = `${path}[${i}]`;
			shape(
				{
					panels: listOf(
						(id, p, c) => {
							if (!isName(id)) c.fail(p, `is not a valid panel id (lowercase letters, digits, "-", max ${MAX_NAME}): ${show(id)}`);
							else if (seen.has(id)) c.fail(p, `lists "${id}" a second time`);
							seen.add(id);
						},
						{ max: 60 },
					),
				},
				{ title: text(120), columns: oneOf([1, 2, 3, 4]) },
			)(section, at, { ...ctx, bindings: false });
		});
	},
};
const DASHBOARD = shape({}, DASHBOARD_FIELDS);

/** Problems with dashboard.json. `headline` may bind to a feed, `status` may also be `$worst`. */
export function validateDashboard(dashboard, { bindings = true } = {}) {
	return check((ctx) => DASHBOARD(dashboard, '', ctx), { strict: true, bindings });
}
