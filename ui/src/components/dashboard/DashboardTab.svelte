<script lang="ts">
import { api } from '../../lib/api.js';
import { clock } from '../../lib/clock.svelte.js';
import { ago, type DashboardView, fullTime } from '../../lib/dashboards.js';
import { pollWhileVisible } from '../../lib/poll.js';
import Panel from './Panel.svelte';
import StatusMark from './StatusMark.svelte';

/** `initial` is what the page already loaded to decide whether to show this tab. */
const { name, initial }: { name: string; initial: DashboardView | null } = $props();

// svelte-ignore state_referenced_locally
let view = $state.raw(initial);
let error = $state('');
let refreshing = $state(false);

function take(next: DashboardView) {
	clock.sync();
	view = next;
	error = '';
}

$effect(() => {
	const asked = name;
	return pollWhileVisible(async () => {
		try {
			const next = await api.dashboard(asked);
			if (asked !== name) return null;
			take(next);
			return next.pending ? 1500 : (next.refresh ?? 60) * 1000;
		} catch (err) {
			// What's already drawn stays; it says how old it is.
			error = err instanceof Error ? err.message : 'Could not load the dashboard';
			throw err;
		}
	});
});

async function refresh() {
	const asked = name;
	refreshing = true;
	try {
		let next = await api.refreshDashboard(asked);
		// Feeds have 20 seconds; the polling above takes over after that.
		for (let i = 0; next.pending && i < 20 && asked === name; i++) {
			take(next);
			await new Promise((resolve) => setTimeout(resolve, 1000));
			next = await api.dashboard(asked);
		}
		if (asked === name) take(next);
	} catch (err) {
		error = err instanceof Error ? err.message : 'Could not refresh';
	} finally {
		refreshing = false;
	}
}
</script>

<div class="dashboard">
	{#if error}<p class="problem" role="alert">Could not update: {error}</p>{/if}
	{#if view}
		<div class="head">
			<div class="words">
				{#if view.headline || view.status}
					<div class="headline">
						{#if view.status}<StatusMark status={view.status} />{/if}
						{#if view.headline}<h2>{view.headline}</h2>{/if}
					</div>
				{/if}
				{#if view.because?.length}<p class="because">Because of {view.because.join(', ')}</p>{/if}
				{#if view.updatedAt}<p class="age" title={fullTime(view.updatedAt)}>{name} last changed this {ago(view.updatedAt, clock.now)}</p>{/if}
			</div>
			<button class="refresh" onclick={refresh} disabled={refreshing}>{refreshing ? 'Refreshing…' : 'Refresh'}</button>
		</div>
		{#if view.error}<p class="problem" role="alert">dashboard.json: {view.error}</p>{/if}

		{#each view.sections ?? [] as section}
			<section>
				{#if section.title}<h2 class="section-title">{section.title}</h2>{/if}
				<div class="grid" class:fixed={section.columns} style:--columns={section.columns}>
					{#each section.panels as panel (panel.id)}<Panel member={name} {panel} />{/each}
				</div>
			</section>
		{:else}
			<p class="none">No panels yet.</p>
		{/each}
	{:else if !error}
		<p class="none">Loading…</p>
	{/if}
</div>

<style>
	.head { display: flex; align-items: flex-start; justify-content: space-between; gap: 1rem; margin-bottom: 1.25rem; }
	.words { min-width: 0; }
	.headline { display: flex; flex-wrap: wrap; align-items: center; gap: 0.25rem 0.75rem; }
	h2 { font-size: 1.1rem; font-weight: 650; line-height: 1.4; overflow-wrap: anywhere; }
	.because { font-size: 0.8rem; color: var(--text-muted); overflow-wrap: anywhere; }
	.age { font-size: 0.75rem; color: var(--text-muted); }
	.refresh {
		flex: none;
		padding: 0.375rem 0.75rem;
		border: 1px solid var(--border);
		border-radius: var(--radius);
		font-size: 0.8rem;
		font-weight: 600;
		color: var(--text-muted);
		background: var(--surface);
	}
	.refresh:hover:not(:disabled) { border-color: var(--primary); color: var(--text); }
	.refresh:disabled { opacity: 0.6; }
	section + section { margin-top: 1.5rem; }
	h2.section-title { font-size: 0.8rem; font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em; color: var(--text-muted); margin-bottom: 0.6rem; }
	.grid { display: grid; gap: 0.9rem; grid-template-columns: repeat(auto-fit, minmax(min(100%, 20rem), 1fr)); align-items: start; }
	.grid.fixed { grid-template-columns: repeat(var(--columns), minmax(0, 1fr)); }
	.problem { font-size: 0.85rem; color: var(--danger); background: var(--danger-subtle); padding: 0.5rem 0.75rem; border-radius: var(--radius); margin-bottom: 1rem; overflow-wrap: anywhere; }
	.none { text-align: center; padding: 2rem; color: var(--text-muted); }
	@media (max-width: 700px) {
		.grid, .grid.fixed { grid-template-columns: minmax(0, 1fr); }
	}
</style>
