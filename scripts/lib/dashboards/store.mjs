/**
 * Reading and changing a member's dashboard files.
 *
 * The one implementation behind the MCP tools and the dashboard's API. Each
 * panel is its own file, so changing one never means reading or rewriting the
 * others. Every check runs before anything is written.
 */

import { dashError, listInside, memberRoot, readInside, removeInside, requireName, writeInside } from './files.mjs';
import { listFeeds } from './feeds.mjs';
import { boundFeeds, componentOf, validateDashboard, validatePanel } from './schema.mjs';
import { lockState } from '../lock.mjs';

export const MAX_PANEL_BYTES = 64 * 1024;
export const MAX_COMPONENT_BYTES = 256 * 1024;
const DIR = 'dashboard';
const MAIN = [DIR, 'dashboard.json'];
const panelPath = (id) => [DIR, 'panels', `${id}.json`];

const toJson = (value) => `${JSON.stringify(value, null, '\t')}\n`;

/** Read a JSON object, as `{ value, mtimeMs }` or `{ error, mtimeMs }`; null when there's no file. */
async function readJson(root, segments) {
	let file;
	try {
		file = await readInside(root, segments, MAX_PANEL_BYTES);
	} catch (err) {
		return { error: err.message };
	}
	if (!file) return null;
	try {
		return { value: JSON.parse(file.text), mtimeMs: file.mtimeMs };
	} catch (err) {
		// The member's own file, so the parser's hint (which quotes it) helps.
		return { error: `${segments.at(-1)} is not valid JSON: ${err.message}`, mtimeMs: file.mtimeMs };
	}
}

export async function readPanel(root, id) {
	const file = await readJson(root, panelPath(id));
	if (!file) return null;
	if (file.error) return file;
	const errors = validatePanel(file.value);
	return errors.length > 0 ? { ...file, error: errors.join('; ') } : file;
}

/**
 * Everything written in a member's dashboard folder: `{ exists, dashboard,
 * error, mtimeMs, sections, panels }`. A broken dashboard.json costs its own
 * content, not the panels. A panel no section lists joins the last one, so
 * adding a panel file is enough to show it.
 */
export async function readDashboard(teamDir, member) {
	const root = await memberRoot(teamDir, member);
	const main = await readJson(root, MAIN);
	const errors = main && !main.error ? validateDashboard(main.value) : [];
	const error = main?.error ?? (errors.length > 0 ? `dashboard.json: ${errors.join('; ')}` : null);
	const dashboard = error || !main ? {} : main.value;

	const ids = (await listInside(root, [DIR, 'panels'], ['.json'])).map((p) => p.name);
	const sections = (dashboard.layout ?? []).map((s) => ({ ...s, panels: [...s.panels] }));
	const placed = new Set(sections.flatMap((s) => s.panels));
	const loose = ids.filter((id) => !placed.has(id));
	if (loose.length > 0) {
		if (sections.length === 0) sections.push({ panels: [] });
		sections.at(-1).panels.push(...loose);
	}
	const panels = Object.fromEntries(
		await Promise.all(
			sections
				.flatMap((s) => s.panels)
				.map(async (id) => [id, (await readPanel(root, id)) ?? { error: `there is no panels/${id}.json` }]),
		),
	);
	return { root, exists: Boolean(main) || ids.length > 0, dashboard, error, mtimeMs: main?.mtimeMs, sections, panels };
}

/** A component's HTML, or null. */
export async function readComponent(teamDir, member, name) {
	requireName(name, 'Component');
	const root = await memberRoot(teamDir, member);
	const file = await readInside(root, [DIR, 'components', `${name}.html`], MAX_COMPONENT_BYTES);
	return file && { html: file.text, mtimeMs: file.mtimeMs };
}

/** What a member sees with `get_dashboard`: its files as written, what else is there, and what's wrong. */
export async function getDashboard(teamDir, member) {
	const { root, exists, dashboard, error, sections, panels } = await readDashboard(teamDir, member);
	const feeds = await listFeeds(teamDir, member);
	const components = (await listInside(root, [DIR, 'components'], ['.html'])).map((c) => c.name);
	const problems = error ? [error] : [];
	for (const feed of feeds) if (feed.error) problems.push(`feed ${feed.name}: ${feed.error}`);
	const known = new Set(feeds.map((f) => f.name));
	const wanted = (where, value) => {
		for (const name of value) if (!known.has(name)) problems.push(`${where}: there is no feed called "${name}"`);
	};
	wanted('dashboard.json', boundFeeds(dashboard));
	for (const [id, panel] of Object.entries(panels)) {
		if (panel.error) {
			problems.push(`panel ${id}: ${panel.error}`);
			continue;
		}
		wanted(`panel ${id}`, panelFeeds(panel.value));
		const component = componentOf(panel.value.type);
		if (component && !components.includes(component)) problems.push(`panel ${id}: there is no components/${component}.html`);
	}
	return {
		exists,
		...dashboard,
		layout: sections,
		panels: Object.fromEntries(Object.entries(panels).map(([id, p]) => [id, p.value ?? null])),
		feeds,
		components,
		problems,
	};
}

/** Every feed a panel uses. */
export function panelFeeds(panel) {
	const { feed, feeds, ...rest } = panel;
	return new Set([...(feed ? [feed] : []), ...(Array.isArray(feeds) ? feeds : []), ...boundFeeds(rest)]);
}

/** dashboard.json as it stands, for a change to build on. Refuses to overwrite one it can't read. */
async function currentDashboard(root) {
	const main = await readJson(root, MAIN);
	if (!main) return {};
	if (main.error) throw dashError(409, `${main.error}. Fix or delete dashboard/dashboard.json first.`);
	return main.value !== null && typeof main.value === 'object' && !Array.isArray(main.value) ? main.value : {};
}

/**
 * Changes run one at a time: an agent often sends several tool calls at once,
 * and each reads dashboard.json before writing it. The queue keeps this
 * process's calls in the order they came; the lock keeps other processes (a
 * chat beside a cycle) out.
 */
let changes = Promise.resolve();
const inTurn =
	(change) =>
	(teamDir, member, ...args) => {
		const result = changes.then(async () => {
			await memberRoot(teamDir, member); // also vets the name before it becomes a file name
			return lockState(teamDir, `dashboard-${member}`, () => change(teamDir, member, ...args));
		});
		changes = result.catch(() => {});
		return result;
	};

/** Change the headline, status or layout. What isn't given stays; null clears. */
export const setDashboard = inTurn(async (teamDir, member, { headline, status, layout }) => {
	const root = await memberRoot(teamDir, member);
	const next = { ...(await currentDashboard(root)) };
	for (const [key, value] of Object.entries({ headline, status, layout })) {
		if (value === null) delete next[key];
		else if (value !== undefined) next[key] = value;
	}
	const errors = validateDashboard(next);
	if (errors.length > 0) throw dashError(400, `Not saved: ${errors.join('; ')}`);
	await writeInside(root, MAIN, toJson(next));
	const missing = [];
	for (const id of (layout ?? []).flatMap((s) => s.panels)) {
		if (!(await readJson(root, panelPath(id)))) missing.push(id);
	}
	return { missing };
});

/** Add a panel, or replace the one with this id. A new one joins the last section. */
export const setPanel = inTurn(async (teamDir, member, { id, ...panel }) => {
	requireName(id, 'Panel id');
	const errors = validatePanel(panel);
	if (errors.length > 0) throw dashError(400, `Panel "${id}" not saved: ${errors.join('; ')}`);
	const text = toJson(panel);
	if (Buffer.byteLength(text) > MAX_PANEL_BYTES) {
		throw dashError(413, `Panel "${id}" not saved: it is over ${MAX_PANEL_BYTES / 1024} KB. Put bulk data in a feed.`);
	}
	const root = await memberRoot(teamDir, member);
	const main = await currentDashboard(root);
	const layout = Array.isArray(main.layout) ? main.layout : [];
	const placed = layout.some((s) => Array.isArray(s?.panels) && s.panels.includes(id));
	const added = !(await readJson(root, panelPath(id)));
	await writeInside(root, panelPath(id), text);
	if (!placed) {
		const last = layout.at(-1);
		const next = Array.isArray(last?.panels)
			? [...layout.slice(0, -1), { ...last, panels: [...last.panels, id] }]
			: [...layout, { panels: [id] }];
		await writeInside(root, MAIN, toJson({ ...main, layout: next }));
	}
	return { added };
});

/** Remove a panel and its place in the layout. An emptied section stays, with its title. */
export const removePanel = inTurn(async (teamDir, member, { id }) => {
	requireName(id, 'Panel id');
	const root = await memberRoot(teamDir, member);
	const main = await currentDashboard(root);
	const layout = Array.isArray(main.layout) ? main.layout : [];
	const placed = layout.some((s) => Array.isArray(s?.panels) && s.panels.includes(id));
	if (placed) {
		const next = layout.map((s) => (Array.isArray(s?.panels) ? { ...s, panels: s.panels.filter((p) => p !== id) } : s));
		await writeInside(root, MAIN, toJson({ ...main, layout: next }));
	}
	const removed = await removeInside(root, panelPath(id));
	if (!removed && !placed) throw dashError(404, `There is no panel "${id}"`);
});
