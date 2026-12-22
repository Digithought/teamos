<script lang="ts">
import { clock } from '../../lib/clock.svelte.js';
import { ago, fullTime, type ItemStatus } from '../../lib/dashboards.js';
import Link from './Link.svelte';
import StatusMark from './StatusMark.svelte';

interface Row {
	title: string;
	tag?: string;
	note?: string;
	status?: ItemStatus;
	url?: string;
	at?: string;
	age?: string;
}
const { props }: { props: { items: (string | Row)[]; empty?: string } } = $props();
const rows = $derived(props.items.map((item): Row => (typeof item === 'string' ? { title: item } : item)));
const marked = $derived(rows.some((r) => r.status));
</script>

{#if rows.length === 0}
	<p class="empty">{props.empty ?? 'Nothing here'}</p>
{:else}
	<ul>
		{#each rows as row}
			<li>
				{#if marked}<span class="mark">{#if row.status}<StatusMark status={row.status} quiet />{/if}</span>{/if}
				<div class="body">
					<div class="line">
						<span class="title">{#if row.url}<Link url={row.url}>{row.title}</Link>{:else}{row.title}{/if}</span>
						{#if row.tag}<span class="tag">{row.tag}</span>{/if}
						{#if row.at}
							<span class="age" title={fullTime(row.at)}>{ago(row.at, clock.now)}</span>
						{:else if row.age}
							<span class="age">{row.age}</span>
						{/if}
					</div>
					{#if row.note}<div class="note">{row.note}</div>{/if}
				</div>
			</li>
		{/each}
	</ul>
{/if}

<style>
	ul { list-style: none; }
	li { display: flex; gap: 0.5rem; padding: 0.5rem 0; font-size: 0.875rem; line-height: 1.45; }
	li:first-child { padding-top: 0; }
	li:last-child { padding-bottom: 0; }
	li + li { border-top: 1px solid var(--border); }
	.mark { flex: none; width: 1rem; padding-top: 0.15rem; line-height: 1; font-size: 0.9rem; }
	.body { flex: 1; min-width: 0; }
	.line { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0.1rem 0.5rem; }
	.title { font-weight: 550; overflow-wrap: anywhere; min-width: 0; }
	.tag {
		font-size: 0.7rem;
		font-weight: 600;
		padding: 0.02rem 0.45rem;
		border-radius: 99px;
		background: var(--bg);
		border: 1px solid var(--border);
		color: var(--text-muted);
	}
	.age { margin-left: auto; font-size: 0.75rem; color: var(--text-muted); white-space: nowrap; }
	.note { font-size: 0.8rem; color: var(--text-muted); overflow-wrap: anywhere; }
	.empty { color: var(--text-muted); font-size: 0.875rem; }
</style>
