<script lang="ts">
import { clock } from '../../lib/clock.svelte.js';
import { ago, fullTime, type ItemStatus, type Ref } from '../../lib/dashboards.js';
import Link from './Link.svelte';
import StatusMark from './StatusMark.svelte';

interface Project {
	title?: string;
	status?: ItemStatus;
	stage?: string;
	summary?: string;
	next?: string;
	refs?: Ref[];
	updated?: string;
}
/** One project. In a `project` panel the panel's own heading carries the title and status. */
const { project, headed = false }: { project: Project; headed?: boolean } = $props();
</script>

<div class="project">
	{#if headed}
		<div class="head">
			<h4>{project.title}</h4>
			{#if project.status}<StatusMark status={project.status} />{/if}
			{#if project.stage}<span class="stage">{project.stage}</span>{/if}
			{#if project.updated}<span class="updated" title={fullTime(project.updated)}>{ago(project.updated, clock.now)}</span>{/if}
		</div>
	{:else if project.stage}
		<div class="head"><span class="stage">{project.stage}</span></div>
	{/if}
	{#if project.summary}<p class="summary">{project.summary}</p>{/if}
	{#if project.next}<p class="next"><span>Next</span> {project.next}</p>{/if}
	{#if project.refs?.length}
		<div class="refs">
			{#each project.refs as ref}<Link url={ref.url}>{ref.label}</Link>{/each}
		</div>
	{/if}
</div>

<style>
	.project { font-size: 0.875rem; line-height: 1.5; }
	.head { display: flex; align-items: center; flex-wrap: wrap; gap: 0.25rem 0.6rem; margin-bottom: 0.15rem; }
	h4 { font-size: 0.925rem; font-weight: 650; overflow-wrap: anywhere; }
	.stage {
		font-size: 0.7rem;
		font-weight: 600;
		padding: 0.05rem 0.5rem;
		border-radius: 99px;
		border: 1px solid var(--border);
		color: var(--text-muted);
	}
	.updated { margin-left: auto; font-size: 0.75rem; color: var(--text-muted); white-space: nowrap; }
	p { white-space: pre-line; overflow-wrap: anywhere; }
	.summary { color: var(--text-muted); }
	.next span { font-weight: 650; margin-right: 0.25rem; }
	.refs { display: flex; flex-wrap: wrap; gap: 0.15rem 0.9rem; margin-top: 0.25rem; font-size: 0.8rem; }
</style>
