/** What the dashboards API answers with. Built by scripts/lib/dashboards/view.mjs, which has already checked it. */

export type Status = 'ok' | 'watch' | 'trouble';
export type ItemStatus = Status | 'done' | 'paused';
export type Scalar = string | number | boolean;

interface Head {
	member: string;
	headline?: string | null;
	status?: Status | null;
	/** What makes a feed-driven status other than ok. */
	because?: string[];
	/** Its status waits on a feed's first run. */
	checking?: boolean;
	updatedAt?: string | null;
	/** dashboard.json itself can't be read. */
	error?: string | null;
	pending?: boolean;
}

export type OverviewRow = Head;

export interface DashboardView extends Head {
	exists: boolean;
	/** Seconds until something here could next change. */
	refresh?: number;
	sections?: { title?: string; columns?: number; panels: PanelView[] }[];
}

export interface PanelView {
	id: string;
	type?: string;
	title?: string | null;
	note?: string | null;
	badge?: Scalar | null;
	status?: ItemStatus | null;
	because?: string[];
	width?: 'full' | 'normal';
	/** Why it can't be drawn. */
	error?: string | null;
	/** Null while its first data is on the way. */
	props?: any;
	/** Bindings that found nothing. */
	missing?: string[];
	feedErrors: { feed: string; error: string }[];
	pending: boolean;
	stale: boolean;
	/** When the panel's file last changed. */
	updatedAt: string | null;
	/** When its oldest feed last succeeded. */
	asOf: string | null;
	/** Custom panels only. */
	component?: { name: string; rev: number };
	height?: number | null;
	feeds?: Record<string, unknown>;
}

export interface ComponentSource {
	html: string;
	mtimeMs: number;
}

export interface Ref {
	label: string;
	url: string;
}

export const STATUS_LABEL: Record<ItemStatus, string> = {
	ok: 'OK',
	watch: 'Watch',
	trouble: 'Trouble',
	done: 'Done',
	paused: 'Paused',
};

/** A length of time in the largest unit that says something: "45s", "12 min", "3 h", "2 d". */
export function span(ms: number): string {
	const s = Math.max(0, ms) / 1000;
	if (s < 60) return `${Math.floor(s)}s`;
	if (s < 3600) return `${Math.floor(s / 60)} min`;
	if (s < 48 * 3600) return `${Math.floor(s / 3600)} h`;
	return `${Math.floor(s / 86400)} d`;
}

/** A wait in its two largest units, for when one is too coarse: "3d 15h", "15h 20m", "20m". The last minute counts as one. */
export function countdown(ms: number): string {
	const m = Math.max(1, Math.ceil(ms / 60_000));
	const [d, h] = [Math.floor(m / 1440), Math.floor(m / 60) % 24];
	const parts = d ? [`${d}d`, h && `${h}h`] : [h && `${h}h`, m % 60 && `${m % 60}m`];
	return parts.filter(Boolean).join(' ');
}

/** "3 h ago", or "in 3 h" for a time to come. */
export function ago(iso: string, now: number): string {
	const ms = now - Date.parse(iso);
	if (ms < 0) return `in ${span(-ms)}`;
	return ms < 45_000 ? 'just now' : `${span(ms)} ago`;
}

export function fullTime(iso: string): string {
	return new Date(iso).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

/** Numbers with grouping; anything else as it came. */
export function show(value: Scalar | null | undefined): string {
	if (value === null || value === undefined) return '';
	return typeof value === 'number' ? value.toLocaleString(undefined, { maximumFractionDigits: 2 }) : String(value);
}
