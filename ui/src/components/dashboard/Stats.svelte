<script lang="ts">
import { type ItemStatus, type Scalar, show } from '../../lib/dashboards.js';
import Spark from './Spark.svelte';
import StatusMark from './StatusMark.svelte';

interface Item {
	label: string;
	value: Scalar;
	unit?: string;
	delta?: Scalar;
	status?: ItemStatus;
	note?: string;
	trend?: number[];
}
const { props }: { props: { items: Item[] } } = $props();

const signed = (delta: Scalar) => (typeof delta === 'number' && delta > 0 ? `+${show(delta)}` : show(delta));
</script>

<div class="stats">
	{#each props.items as item}
		<div class="tile">
			<div class="label">
				{#if item.status}<StatusMark status={item.status} quiet />{/if}
				{item.label}
			</div>
			<div class="value" class:long={show(item.value).length > 9}>
				{show(item.value)}{#if item.unit}<span class="unit" class:tight={item.unit === '%'}>{item.unit}</span>{/if}
				{#if item.delta !== undefined && item.delta !== null && item.delta !== ''}<span class="delta">{signed(item.delta)}</span>{/if}
			</div>
			{#if item.trend && item.trend.length > 1}<Spark values={item.trend} />{/if}
			{#if item.note}<div class="note">{item.note}</div>{/if}
		</div>
	{:else}
		<p class="none">Nothing to show</p>
	{/each}
</div>

<style>
	.stats {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(min(100%, 8.5rem), 1fr));
		gap: 1rem 1.25rem;
	}
	.tile { min-width: 0; }
	.label { font-size: 0.78rem; color: var(--text-muted); display: flex; align-items: center; gap: 0.35rem; line-height: 1.3; }
	.value { font-size: 1.5rem; font-weight: 650; line-height: 1.3; letter-spacing: -0.01em; overflow-wrap: anywhere; }
	.value.long { font-size: 1.05rem; letter-spacing: 0; }
	.unit { font-size: 0.6em; font-weight: 500; color: var(--text-muted); margin-left: 0.25em; }
	.unit.tight { margin-left: 0.05em; }
	.delta { font-size: 0.78rem; font-weight: 600; color: var(--text-muted); margin-left: 0.4rem; letter-spacing: 0; }
	.note { font-size: 0.75rem; color: var(--text-muted); line-height: 1.4; overflow-wrap: anywhere; }
	.none { color: var(--text-muted); font-size: 0.875rem; }
</style>
