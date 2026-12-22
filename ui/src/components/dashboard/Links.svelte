<script lang="ts">
import type { Ref } from '../../lib/dashboards.js';
import Link from './Link.svelte';

const { props }: { props: { items: (Ref & { note?: string })[] } } = $props();
</script>

<ul>
	{#each props.items as item}
		<li>
			<Link url={item.url}>{item.label}</Link>
			{#if item.note}<span class="note">{item.note}</span>{/if}
		</li>
	{:else}
		<li class="note">No links</li>
	{/each}
</ul>

<style>
	ul { list-style: none; font-size: 0.875rem; line-height: 1.5; }
	li { padding: 0.2rem 0; overflow-wrap: anywhere; }
	.note { color: var(--text-muted); font-size: 0.8rem; margin-left: 0.4rem; }
	li.note { margin: 0; }
</style>
