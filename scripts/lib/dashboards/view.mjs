/**
 * A dashboard ready to draw: bindings filled in, every panel checked, and each
 * marked with how old it is.
 *
 * All of that happens here rather than in the browser, so there is one set of
 * rules and the page only draws. A panel that can't be drawn carries its own
 * `error`; it never costs the others.
 */

import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { FeedRunner } from './feeds.mjs';
import { readInside } from './files.mjs';
import {
	boundFeeds,
	componentOf,
	mergeFeed,
	resolveBindings,
	resolveStatus,
	validateCustomProps,
	validateDashboard,
	validateProps,
} from './schema.mjs';
import { MAX_COMPONENT_BYTES, panelFeeds, readComponent, readDashboard } from './store.mjs';

/** A panel written by hand and left this long is probably out of date. */
export const WRITTEN_STALE_MS = 7 * 24 * 3600 * 1000;

const iso = (ms) => (ms === null || ms === undefined ? null : new Date(ms).toISOString());

export class DashboardViews {
	constructor({ teamDir, repoRoot, config, runner, now = Date.now }) {
		this.teamDir = teamDir;
		this.now = now;
		this.runner = runner ?? new FeedRunner({ teamDir, repoRoot, config, now });
	}

	/** The whole dashboard. Starts any script feed on it that is due. */
	async view(member, { force = false } = {}) {
		const files = await readDashboard(this.teamDir, member);
		if (!files.exists) return { member, exists: false };
		const names = boundFeeds(files.dashboard);
		for (const panel of Object.values(files.panels)) {
			if (!panel.error) for (const name of panelFeeds(panel.value)) names.add(name);
		}
		const feeds = await this._feeds(member, names, force);
		const panels = {};
		for (const [id, panel] of Object.entries(files.panels)) panels[id] = await this._panel(files.root, id, panel, feeds);
		return {
			member,
			exists: true,
			...this._head(files, feeds),
			error: files.error,
			pending: [...feeds.values()].some((f) => f.pending),
			// How soon anything here could next change.
			refresh: Math.min(60, ...[...feeds.values()].map((f) => f.refresh ?? 60)),
			sections: files.sections.map((s) => ({ ...s, panels: s.panels.map((id) => panels[id]) })),
		};
	}

	/**
	 * One line per member with a dashboard. Runs only the feeds a headline or
	 * status is bound to.
	 */
	async overview() {
		const entries = await readdir(join(this.teamDir, 'members'), { withFileTypes: true }).catch(() => []);
		const rows = await Promise.all(
			entries
				.filter((e) => e.isDirectory())
				.map(async ({ name: member }) => {
					try {
						const files = await readDashboard(this.teamDir, member);
						if (!files.exists) return null;
						const feeds = await this._feeds(member, boundFeeds(files.dashboard), false);
						return {
							member,
							...this._head(files, feeds),
							error: files.error,
							pending: [...feeds.values()].some((f) => f.pending),
						};
					} catch (err) {
						// A folder that isn't a member's (a name we'd refuse) has no dashboard.
						return err.status ? null : { member, error: err.message };
					}
				}),
		);
		return rows.filter(Boolean);
	}

	async component(member, name) {
		return readComponent(this.teamDir, member, name);
	}

	async _feeds(member, names, force) {
		return new Map(
			await Promise.all([...names].map(async (name) => [name, await this.runner.read(member, name, { force })])),
		);
	}

	_head({ dashboard, mtimeMs, panels }, feeds) {
		const value = (name) => feeds.get(name)?.value;
		const headline = resolveBindings({ headline: dashboard.headline }, value).headline;
		const bound = boundFeeds({ status: dashboard.status });
		// Before a feed's first run ends there's nothing to say yet, not even "watch".
		const checking = [...bound].some((name) => value(name) === undefined && feeds.get(name)?.pending);
		const { status, because } = resolveStatus(dashboard.status, value, (name) => feeds.get(name)?.stale);
		const written = [mtimeMs, ...Object.values(panels).map((p) => p.mtimeMs)].filter((ms) => ms !== undefined);
		// What a feed put in the headline is held to the headline's own rules.
		const ok = headline === undefined || validateDashboard({ headline }, { bindings: false }).length === 0;
		return {
			headline: ok ? (headline ?? null) : null,
			status: checking ? null : (status ?? null),
			because: checking ? [] : because,
			checking,
			updatedAt: written.length > 0 ? iso(Math.max(...written)) : null,
		};
	}

	async _panel(root, id, { value: panel, error, mtimeMs }, feeds) {
		const base = { id, updatedAt: iso(mtimeMs), stale: false, asOf: null, pending: false, feedErrors: [] };
		if (error) return { ...base, title: typeof panel?.title === 'string' ? panel.title.slice(0, 120) : id, error };

		const used = [...panelFeeds(panel)].map((name) => feeds.get(name));
		const value = (name) => feeds.get(name)?.value;
		const fresh = {
			pending: used.some((f) => f.pending),
			feedErrors: used.filter((f) => f.error).map((f) => ({ feed: f.name, error: f.error })),
			// As old as its oldest feed.
			asOf: used.length > 0 && used.every((f) => f.asOf) ? iso(Math.min(...used.map((f) => f.asOf))) : null,
			stale: used.length > 0 ? used.some((f) => f.stale) : this.now() - mtimeMs > WRITTEN_STALE_MS,
		};

		const { type, feed, feeds: _feeds, width, height, status: writtenStatus, ...written } = panel;
		const missing = [];
		let props = resolveBindings(written, value, missing);
		const component = componentOf(type);
		const feedData = feed ? value(feed) : undefined;
		if (feed && feedData === undefined) missing.push(`feed "${feed}" has no data yet`);
		if (!component) props = mergeFeed(type, props, feedData ?? null);

		// A status bound to a feed, or arriving with the panel's own feed, answers for staleness too.
		const fromFeed = writtenStatus === undefined && !component && Object.hasOwn(props, 'status');
		const { status, because } = resolveStatus(
			fromFeed ? { $feed: feed, path: 'status' } : writtenStatus,
			value,
			(name) => feeds.get(name)?.stale,
		);
		delete props.status;
		const { title, note, badge, ...rest } = props;
		const common = {
			...base,
			...fresh,
			type,
			width: width ?? 'normal',
			title: title ?? null,
			note: note ?? null,
			badge: badge === 0 || badge === '' || badge === false ? null : (badge ?? null),
			status: fresh.pending && missing.length > 0 ? null : (status ?? null),
			because,
			// A binding that found nothing. Not fatal, but the member will want to know.
			missing: fresh.pending ? [] : missing,
		};

		if (component) {
			const errors = validateCustomProps({ title, note, badge });
			if (errors.length > 0) return { ...common, title: id, note: null, badge: null, error: errors.join('; ') };
			const file = await readInside(root, ['dashboard', 'components', `${component}.html`], MAX_COMPONENT_BYTES).catch(
				(err) => ({ error: err.message }),
			);
			if (!file) return { ...common, error: `there is no components/${component}.html` };
			if (file.error) return { ...common, error: file.error };
			return {
				...common,
				component: { name: component, rev: Math.round(file.mtimeMs) },
				height: height ?? null,
				props: rest,
				feeds: Object.fromEntries(used.filter((f) => f.value !== undefined).map((f) => [f.name, f.value])),
			};
		}

		const errors = validateProps(type, props);
		if (errors.length > 0) {
			// With data still to come, the gap is the explanation.
			if (missing.length > 0) return { ...common, title: safeText(title) ?? id, props: null, error: fresh.pending ? null : missing.join('; ') };
			return { ...common, title: safeText(title) ?? id, note: null, badge: null, error: errors.join('; ') };
		}
		return { ...common, props: rest };
	}
}

const safeText = (v) => (typeof v === 'string' ? v.slice(0, 120) : null);
