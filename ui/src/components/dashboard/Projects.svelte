<script lang="ts">
import type { ComponentProps } from 'svelte';
import Project from './Project.svelte';

const { props }: { props: { items: ComponentProps<typeof Project>['project'][] } } = $props();
</script>

{#each props.items as project}
	<div class="entry"><Project {project} headed /></div>
{:else}
	<p class="none">No projects</p>
{/each}

<style>
	.entry + .entry { border-top: 1px solid var(--border); margin-top: 0.75rem; padding-top: 0.75rem; }
	.none { color: var(--text-muted); font-size: 0.875rem; }
</style>
