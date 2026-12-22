<script lang="ts">
import './theme.css';
import { lastKnown } from '../../lib/chart.js';

/** A small line with no axes: the shape of a run of numbers, ending in a dot at the latest. */
const { values, height = 28 }: { values: (number | null)[]; height?: number } = $props();
let width = $state(120);

const PAD = 5;
const points = $derived.by(() => {
	const known = values.filter((v): v is number => v !== null);
	const min = Math.min(...known);
	const range = Math.max(...known) - min || 1;
	const step = values.length > 1 ? (width - 2 * PAD) / (values.length - 1) : 0;
	return values.map((v, i) => (v === null ? null : { x: PAD + i * step, y: height - PAD - ((v - min) / range) * (height - 2 * PAD) }));
});
const path = $derived(
	points.map((p, i) => (p ? `${i > 0 && points[i - 1] ? 'L' : 'M'}${p.x.toFixed(1)} ${p.y.toFixed(1)}` : '')).join(''),
);
const last = $derived(points[lastKnown(points)]);
</script>

<div class="spark" bind:clientWidth={width} style:height="{height}px">
	<svg {width} {height} aria-hidden="true">
		<path d={path} />
		{#if last}<circle cx={last.x} cy={last.y} r="4" />{/if}
	</svg>
</div>

<style>
	.spark { min-width: 0; overflow: hidden; }
	svg { display: block; }
	path { fill: none; stroke: var(--dash-1); stroke-width: 2; stroke-linejoin: round; stroke-linecap: round; }
	circle { fill: var(--dash-1); stroke: var(--surface); stroke-width: 2; }
</style>
