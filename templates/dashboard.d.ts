/**
 * A member's dashboard: the page the human reads to see how its work stands.
 *
 * Canonical shape per teamos/docs/dashboards.md. Agents change `dashboard.json`
 * and `panels/` through the MCP tools `get_dashboard`, `set_dashboard`,
 * `set_panel` and `remove_panel`, which check them. Feeds and components are
 * files the member writes itself.
 */

export type Status = 'ok' | 'watch' | 'trouble';
/** An item can also be finished or waiting. */
export type ItemStatus = Status | 'done' | 'paused';

/** Data from a feed, in place of a written value. */
export interface Binding {
	$feed: string;
	/** Dotted, e.g. `accounts.0.usedPct`. Absent means the whole feed. */
	path?: string;
	/** For a list of objects: prop -> the field that fills it, or several fields to join with " · ". */
	map?: Record<string, string | string[]>;
}

/** The worst of several. A bare name means that feed's own `status`. */
export interface Worst {
	$worst: (string | Binding)[];
}

/** Any value in a panel's props may be a binding instead. */
export type Bound<T> = T | Binding;

/** Root structure for team/members/<name>/dashboard/dashboard.json */
export interface Dashboard {
	/** One line: how things stand. */
	headline?: Bound<string>;
	status?: Status | Binding | Worst;
	layout?: Section[];
}

export interface Section {
	title?: string;
	/** Absent means as many as fit. */
	columns?: 1 | 2 | 3 | 4;
	/** Panel ids. A panel no section names joins the last one. */
	panels: string[];
}

/** Fields every panel may have. */
export interface PanelBase {
	title?: Bound<string>;
	/** Fill the props from this feed. Props written here win. */
	feed?: string;
	width?: 'full' | 'normal';
	/** A line under the title. */
	note?: Bound<string>;
	status?: ItemStatus | Binding | Worst;
	/** A count or word beside the title, hidden at 0 or blank. */
	badge?: Bound<string | number>;
}

/** Root structure for team/members/<name>/dashboard/panels/<id>.json */
export type Panel = PanelBase &
	(
		| { type: 'stats'; items?: Bound<Stat[]> }
		| ({ type: 'meter'; items?: Bound<MeterItem[]>; max?: number; unit?: string } & Thresholds)
		| ({ type: 'project' } & Partial<Project>)
		| { type: 'projects'; items?: Bound<(Project & { updated?: string })[]> }
		| { type: 'list'; items?: Bound<(string | ListItem)[]>; empty?: string }
		| { type: 'table'; columns: (string | Column)[]; rows?: Bound<(Cell[] | Record<string, unknown>)[]>; empty?: string }
		| { type: 'chart'; kind: 'line' | 'bar' | 'spark'; series?: Bound<Series[]>; x?: Bound<(string | number)[]>; unit?: string }
		| { type: 'timeline'; items?: Bound<TimelineItem[]>; empty?: string }
		| { type: 'markdown'; text?: Bound<string> }
		| { type: 'links'; items?: Bound<LinkItem[]> }
		| CustomPanel
	);

/** Drawn by `components/<name>.html`. Any other field is a prop for the component. */
export interface CustomPanel {
	type: `custom:${string}`;
	/** Feeds the component may read with `teamos.feed(name)`. */
	feeds?: string[];
	/** Pixels. Absent means as tall as its content. */
	height?: number;
	[prop: string]: unknown;
}

export interface Stat {
	label: string;
	value: string | number | boolean;
	unit?: string;
	delta?: string | number;
	status?: ItemStatus;
	note?: string;
	trend?: number[];
}

/** At or above these the meter turns `watch` or `trouble`, unless `status` is set. */
export interface Thresholds {
	warnAt?: number;
	troubleAt?: number;
}

export interface MeterItem extends Thresholds {
	label: string;
	/** Who or what it is, e.g. an account's email address. Shown under the label. */
	detail?: string;
	value: number;
	/** Where it is heading, in a few words: "on pace for 62%". Shown above the middle of the bar. */
	pace?: string;
	/** Defaults to 100. */
	max?: number;
	unit?: string;
	note?: string;
	/** ISO date the count starts again. Shown in the reader's own time zone, with how long until then. */
	resets?: string;
	status?: ItemStatus;
}

export interface Project {
	title: string;
	status?: ItemStatus;
	stage?: string;
	summary?: string;
	next?: string;
	refs?: { label: string; url: string }[];
}

export interface ListItem {
	title: string;
	tag?: string;
	note?: string;
	status?: ItemStatus;
	/** http(s), or `#/...` for a page of the web dashboard. From a feed, http(s) only. */
	url?: string;
	/** ISO date, shown as an age. */
	at?: string;
	/** An age already in words. */
	age?: string;
}

export type Cell = string | number | boolean | null;

export interface Column {
	key: string;
	label?: string;
	align?: 'left' | 'right';
	format?: 'number' | 'ago' | 'status';
}

/** Up to 8 in a chart, all in the same unit. `null` is a gap. */
export interface Series {
	name: string;
	values: Bound<(number | null)[]>;
}

export interface TimelineItem {
	at: string;
	title: string;
	note?: string;
	status?: ItemStatus;
	url?: string;
}

export interface LinkItem {
	label: string;
	url: string;
	note?: string;
}

/** Root structure for team/members/<name>/dashboard/feeds/<name>.json */
export interface FeedSettings {
	/** Seconds before its data is fetched again. Default 60 for a script, 300 for a data file; never under 15. */
	refresh?: number;
}
