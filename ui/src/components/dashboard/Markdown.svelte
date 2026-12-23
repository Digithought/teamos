<script lang="ts">
import { type Block, type Inline, parseMarkdown } from '../../lib/markdown.js';
import Link from './Link.svelte';

const { text }: { text: string } = $props();
const tree = $derived(parseMarkdown(text));
</script>

{#snippet inlines(nodes: Inline[])}
	{#each nodes as node}
		{#if node.kind === 'text'}{node.text}
		{:else if node.kind === 'code'}<code>{node.text}</code>
		{:else if node.kind === 'strong'}<strong>{@render inlines(node.children)}</strong>
		{:else if node.kind === 'em'}<em>{@render inlines(node.children)}</em>
		{:else if node.kind === 'del'}<del>{@render inlines(node.children)}</del>
		{:else if node.kind === 'link'}<Link url={node.url}>{@render inlines(node.children)}</Link>
		{:else}<br />{/if}
	{/each}
{/snippet}

{#snippet blocks(nodes: Block[], tight: boolean)}
	{#each nodes as node}
		{#if node.kind === 'heading'}
			<svelte:element this={node.level < 3 ? 'h4' : 'h5'}>{@render inlines(node.children)}</svelte:element>
		{:else if node.kind === 'para'}
			{#if tight}<span class="para">{@render inlines(node.children)}</span>{:else}<p>{@render inlines(node.children)}</p>{/if}
		{:else if node.kind === 'code'}<pre><code>{node.text}</code></pre>
		{:else if node.kind === 'quote'}<blockquote>{@render blocks(node.children, false)}</blockquote>
		{:else if node.kind === 'list'}
			{#if node.ordered}
				<ol start={node.start}>{#each node.items as item}<li>{@render blocks(item, true)}</li>{/each}</ol>
			{:else}
				<ul>{#each node.items as item}<li>{@render blocks(item, true)}</li>{/each}</ul>
			{/if}
		{:else if node.kind === 'table'}
			<div class="scroll">
				<table>
					<thead><tr>{#each node.head as cell}<th>{@render inlines(cell)}</th>{/each}</tr></thead>
					<tbody>
						{#each node.rows as row}<tr>{#each row as cell}<td>{@render inlines(cell)}</td>{/each}</tr>{/each}
					</tbody>
				</table>
			</div>
		{:else}<hr />{/if}
	{/each}
{/snippet}

<div class="md">{@render blocks(tree, false)}</div>

<style>
	.md { font-size: 0.875rem; line-height: 1.6; overflow-wrap: anywhere; }
	.md > :global(* + *) { margin-top: 0.6rem; }
	h4 { font-size: 0.975rem; font-weight: 650; }
	h5 { font-size: 0.875rem; font-weight: 650; }
	.para { display: block; }
	ul, ol { padding-left: 1.3rem; }
	li > :global(* + *) { margin-top: 0.2rem; }
	code { font-family: var(--font-mono); font-size: 0.85em; background: var(--bg); padding: 0.1em 0.3em; border-radius: 4px; }
	pre { background: var(--bg); border-radius: var(--radius); padding: 0.6rem 0.75rem; overflow-x: auto; overflow-wrap: normal; line-height: 1.45; }
	pre code { background: none; padding: 0; font-size: 0.8rem; }
	blockquote { border-left: 3px solid var(--border); padding-left: 0.75rem; color: var(--text-muted); }
	.scroll { overflow-x: auto; }
	table { border-collapse: collapse; overflow-wrap: normal; }
	th, td { text-align: left; vertical-align: top; padding: 0.25rem 0.75rem 0.25rem 0; border-bottom: 1px solid var(--border); }
	th { font-weight: 650; }
	hr { border: none; border-top: 1px solid var(--border); }
</style>
