/**
 * The dashboards part of the API. Everything here is a read: a member changes
 * its dashboard with its own tools, never through the page.
 *
 *   GET  /api/dashboards                          one line per member
 *   GET  /api/dashboards/:member                  the dashboard, ready to draw
 *   POST /api/dashboards/:member/refresh          the same, running its feeds now
 *   GET  /api/dashboards/:member/components/:name a component's HTML, as JSON
 *
 * A component's HTML goes out inside JSON so that no address on this origin
 * serves it as a page. Opened as one it would run with the dashboard's own
 * rights; it is only ever drawn in a sandboxed frame.
 */

import type { ComponentSource, DashboardView, OverviewRow } from '../lib/dashboards.js';

/** `DashboardViews` in scripts/lib/dashboards/view.mjs. */
export interface DashboardViews {
	overview(): Promise<OverviewRow[]>;
	view(member: string, options?: { force?: boolean }): Promise<DashboardView>;
	component(member: string, name: string): Promise<ComponentSource | null>;
}

interface Answer {
	body: unknown;
	status?: number;
}

const NOT_FOUND: Answer = { body: { error: 'Not found' }, status: 404 };

export async function dashboardRoute(dashboards: DashboardViews, method: string, path: string): Promise<Answer> {
	let parts: string[];
	try {
		parts = path.split('/').slice(3).map(decodeURIComponent);
	} catch {
		return { body: { error: 'Malformed address' }, status: 400 };
	}
	const [member, section, name] = parts;

	if (method === 'GET' && path === '/api/dashboards') return { body: await dashboards.overview() };
	if (method === 'GET' && parts.length === 1) return { body: await dashboards.view(member) };
	if (method === 'POST' && parts.length === 2 && section === 'refresh') {
		return { body: await dashboards.view(member, { force: true }) };
	}
	if (method === 'GET' && parts.length === 3 && section === 'components') {
		const component = await dashboards.component(member, name);
		return component ? { body: component } : NOT_FOUND;
	}
	return NOT_FOUND;
}
