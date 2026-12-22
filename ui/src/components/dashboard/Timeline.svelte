<script lang="ts">
import { clock } from '../../lib/clock.svelte.js';
import { ago, fullTime, type ItemStatus } from '../../lib/dashboards.js';
import Link from './Link.svelte';
import StatusMark from './StatusMark.svelte';

interface Entry {
	at: string;
	title: string;
	note?: string;
	status?: ItemStatus;
	url?: string;
}
const { props }: { props: { items: Entry[]; empty?: string } } = $props();
</script>

{#if props.items.length === 0}
	<p class="empty">{props.empty ?? 'Nothing here'}</p>
{:else}
	<ol>
		{#each props.items as entry}
			<li>
				<span class="mark">{#if entry.status}<StatusMark status={entry.status} quiet />{:else}<span class="dot"></span>{/if}</span>
				<div class="body">
					<time datetime={entry.at} title={fullTime(entry.at)}>{ago(entry.at, clock.now)}</time>
					<div class="title">{#if entry.url}<Link url={entry.url}>{entry.title}</Link>{:else}{entry.title}{/if}</div>
					{#if entry.note}<div class="note">{entry.note}</div>{/if}
				</div>
			</li>
		{/each}
	</ol>
{/if}

<style>
	ol { list-style: none; }
	li { display: flex; gap: 0.6rem; position: relative; padding-bottom: 0.8rem; font-size: 0.875rem; line-height: 1.45; }
	li:last-child { padding-bottom: 0; }
	li:not(:last-child)::before { content: ''; position: absolute; left: 0.5rem; top: 1.75rem; bottom: 0; width: 1px; background: var(--border); }
	.mark { flex: none; width: 1rem; display: flex; justify-content: center; align-items: flex-start; padding-top: 0.2rem; line-height: 1; font-size: 0.9rem; }
	.dot { width: 8px; height: 8px; border-radius: 50%; background: var(--dash-1); margin-top: 0.2rem; }
	.body { flex: 1; min-width: 0; }
	time { font-size: 0.75rem; color: var(--text-muted); }
	.title { font-weight: 550; overflow-wrap: anywhere; }
	.note { font-size: 0.8rem; color: var(--text-muted); overflow-wrap: anywhere; }
	.empty { color: var(--text-muted); font-size: 0.875rem; }
</style>
