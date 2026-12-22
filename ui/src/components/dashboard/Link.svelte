<script lang="ts">
import type { Snippet } from 'svelte';

/** A link from a panel: another site opens in a new tab, "#/..." stays in the dashboard. */
const { url, children }: { url: string; children: Snippet } = $props();
const local = $derived(url.startsWith('#/'));
</script>

<a href={url} target={local ? undefined : '_blank'} rel={local ? undefined : 'noopener noreferrer'}>{@render children()}</a>

<style>
	a { overflow-wrap: anywhere; }
</style>
