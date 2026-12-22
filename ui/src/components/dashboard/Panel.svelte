<script lang="ts">
import { clock } from '../../lib/clock.svelte.js';
import { ago, fullTime, type PanelView, show } from '../../lib/dashboards.js';
import Chart from './Chart.svelte';
import CustomPanel from './CustomPanel.svelte';
import DataTable from './DataTable.svelte';
import Links from './Links.svelte';
import List from './List.svelte';
import Markdown from './Markdown.svelte';
import Meter from './Meter.svelte';
import Project from './Project.svelte';
import Projects from './Projects.svelte';
import StatusMark from './StatusMark.svelte';
import Stats from './Stats.svelte';
import Timeline from './Timeline.svelte';

const { member, panel }: { member: string; panel: PanelView } = $props();

const SIMPLE = { stats: Stats, meter: Meter, projects: Projects, list: List, table: DataTable, timeline: Timeline, links: Links };
const Simple = $derived(Object.hasOwn(SIMPLE, panel.type ?? '') ? SIMPLE[panel.type as keyof typeof SIMPLE] : null);
const since = $derived(panel.asOf ?? (panel.feedErrors.length > 0 || panel.pending ? null : panel.updatedAt));
</script>

<section class="panel {panel.status ?? ''}" class:full={panel.width === 'full'} data-panel={panel.id}>
	{#if panel.title || panel.status || panel.badge}
		<header>
			{#if panel.title}<h3>{panel.title}</h3>{/if}
			{#if panel.badge}<span class="badge">{show(panel.badge)}</span>{/if}
			{#if panel.status}<span class="mark"><StatusMark status={panel.status} /></span>{/if}
		</header>
	{/if}
	{#if panel.note}<p class="note">{panel.note}</p>{/if}

	<div class="body">
		{#if panel.error}
			<p class="error">{panel.error}</p>
		{:else if !panel.props}
			<p class="wait">Waiting for its first data…</p>
		{:else}
			<svelte:boundary>
				{#if Simple}<Simple props={panel.props} />
				{:else if panel.type === 'project'}<Project project={panel.props} />
				{:else if panel.type === 'markdown'}<Markdown text={panel.props.text} />
				{:else if panel.type === 'chart'}<Chart props={panel.props} label={panel.title ?? panel.id} />
				{:else if panel.component}<CustomPanel {member} {panel} />
				{:else}<p class="error">This page can't draw a "{panel.type}" panel</p>{/if}
				{#snippet failed(err)}<p class="error">{err instanceof Error ? err.message : 'This panel could not be drawn'}</p>{/snippet}
			</svelte:boundary>
		{/if}
	</div>

	{#each panel.feedErrors as { feed, error }}<p class="feed-error">Feed {feed}: {error}</p>{/each}
	{#if !panel.error}{#each panel.missing ?? [] as gap}<p class="feed-error">{gap}</p>{/each}{/if}
	{#if since}
		<footer class:stale={panel.stale} title={fullTime(since)}>
			{panel.stale ? 'Out of date: ' : ''}{panel.asOf ? 'updated' : 'written'}
			{ago(since, clock.now)}
		</footer>
	{/if}
</section>

<style>
	.panel {
		background: var(--surface);
		border: 1px solid var(--border);
		border-radius: var(--radius);
		padding: 0.9rem 1rem 0.7rem;
		min-width: 0;
		display: flex;
		flex-direction: column;
	}
	.panel.watch { border-top: 3px solid var(--dash-watch); }
	.panel.trouble { border-top: 3px solid var(--dash-trouble); }
	.full { grid-column: 1 / -1; }
	header { display: flex; align-items: center; gap: 0.5rem; margin-bottom: 0.6rem; }
	h3 { font-size: 0.925rem; font-weight: 650; line-height: 1.35; overflow-wrap: anywhere; min-width: 0; }
	.badge {
		font-size: 0.75rem;
		font-weight: 700;
		line-height: 1.5;
		padding: 0 0.5rem;
		border-radius: 99px;
		background: var(--primary);
		color: var(--on-primary);
	}
	.mark { margin-left: auto; }
	.note { font-size: 0.8rem; color: var(--text-muted); margin: -0.35rem 0 0.6rem; overflow-wrap: anywhere; }
	.body { flex: 1; min-width: 0; }
	.error, .feed-error { font-size: 0.8rem; color: var(--danger); overflow-wrap: anywhere; }
	.feed-error { margin-top: 0.4rem; }
	.wait { color: var(--text-muted); font-size: 0.875rem; }
	footer { margin-top: 0.6rem; font-size: 0.7rem; color: var(--text-muted); }
	footer.stale { color: var(--danger); font-weight: 600; }
</style>
