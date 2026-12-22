<script lang="ts">
import './theme.css';
import { lastKnown, niceTicks, tickText, xLabels, yDomain } from '../../lib/chart.js';
import { fullTime, type Scalar, show } from '../../lib/dashboards.js';
import DataTable from './DataTable.svelte';
import Spark from './Spark.svelte';

interface Props {
	kind: 'line' | 'bar' | 'spark';
	series: { name: string; values: (number | null)[] }[];
	x?: Scalar[];
	unit?: string;
}
const { props, label }: { props: Props; label: string } = $props();

const HEIGHT = 200;
const TOP = 10;
const BOTTOM = 24;
/** Rough width of a character at the axis font size, enough to keep labels apart. */
const CHAR = 7;

let width = $state(320);
/** The x position under the pointer or the arrow keys. */
let at = $state<number | null>(null);
let asTable = $state(false);

const colour = (i: number) => `var(--dash-${i + 1})`;
const unit = $derived(props.unit === '%' ? '%' : props.unit ? ` ${props.unit}` : '');
const count = $derived(Math.max(...props.series.map((s) => s.values.length)));
const labels = $derived(xLabels((props.x ?? []).slice(0, count)));
const bars = $derived(props.kind === 'bar');

const ticks = $derived(
	niceTicks(...yDomain(props.series.flatMap((s) => s.values.filter((v): v is number => v !== null)), bars)),
);
const left = $derived(Math.max(...ticks.map((t) => tickText(t).length)) * CHAR + 10);
const nameWidth = $derived(Math.min(16, Math.max(...props.series.map((s) => s.name.length))) * CHAR + 14);
const roomForNames = $derived(!bars && props.series.length > 1 && props.series.length <= 4 && width > 420);
const right = $derived(roomForNames ? nameWidth : 12);
const plotWidth = $derived(Math.max(10, width - left - right));

const y = $derived.by(() => {
	const low = ticks[0];
	const range = ticks[ticks.length - 1] - low;
	return (v: number) => TOP + (1 - (v - low) / range) * (HEIGHT - TOP - BOTTOM);
});
/** Bars sit in the middle of equal slots; a line runs edge to edge. */
const slot = $derived(bars ? plotWidth / count : plotWidth / Math.max(1, count - 1));
const x = $derived((i: number) => (bars ? left + slot * (i + 0.5) : count === 1 ? left + plotWidth / 2 : left + slot * i));

const lines = $derived(
	bars
		? []
		: props.series.map(({ name, values }) => {
				let path = '';
				values.forEach((v, i) => {
					if (v !== null) path += `${i > 0 && values[i - 1] !== null ? 'L' : 'M'}${x(i).toFixed(1)} ${y(v).toFixed(1)}`;
				});
				const last = lastKnown(values);
				// A point with a gap either side has no line to show it.
				const alone = values.flatMap((v, i) => (v !== null && (values[i - 1] ?? null) === null && (values[i + 1] ?? null) === null ? [i] : []));
				return { name, path, last, alone, end: last < 0 ? 0 : y(values[last] as number) };
			}),
);
/** Names beside the line ends, unless two would sit on each other; the legend has them either way. */
const named = $derived.by(() => {
	const ends = lines.filter((l) => l.last === count - 1).map((l) => l.end).sort((a, b) => a - b);
	return roomForNames && ends.every((e, i) => i === 0 || e - ends[i - 1] >= 14);
});

const barWidth = $derived(Math.max(1, Math.min(24, (slot * 0.75 - 2 * (props.series.length - 1)) / props.series.length)));
function barPath(s: number, i: number, v: number): string {
	const group = barWidth * props.series.length + 2 * (props.series.length - 1);
	const x0 = x(i) - group / 2 + s * (barWidth + 2);
	const base = y(Math.min(Math.max(0, ticks[0]), ticks[ticks.length - 1]));
	const tip = y(v);
	const r = Math.min(4, barWidth / 2, Math.abs(base - tip));
	const d = tip < base ? r : -r;
	return `M${x0} ${base}V${tip + d}Q${x0} ${tip} ${x0 + r} ${tip}H${x0 + barWidth - r}Q${x0 + barWidth} ${tip} ${x0 + barWidth} ${tip + d}V${base}Z`;
}

/** Every nth x label, so that they never touch. */
const shown = $derived.by(() => {
	if (labels.length === 0) return [];
	const widest = Math.max(...labels.map((l) => l.length)) * CHAR + 14;
	const every = Math.max(1, Math.ceil(widest / slot));
	return labels
		.map((text, i) => {
			const half = (text.length * CHAR) / 2;
			// Centred on its point, unless that would run it off the edge.
			return { text, i, anchor: x(i) - half < 0 ? 'start' : x(i) + half > width ? 'end' : 'middle' };
		})
		.filter(({ i }) => i % every === 0);
});

function nearest(e: PointerEvent) {
	const box = (e.currentTarget as HTMLElement).getBoundingClientRect();
	const px = e.clientX - box.left - left;
	at = Math.min(count - 1, Math.max(0, bars ? Math.floor(px / slot) : Math.round(px / slot)));
}
function step(e: KeyboardEvent) {
	const to = { ArrowLeft: (at ?? count) - 1, ArrowRight: (at ?? -1) + 1, Home: 0, End: count - 1 }[e.key];
	if (e.key === 'Escape') at = null;
	else if (to !== undefined) at = Math.min(count - 1, Math.max(0, to));
	else return;
	e.preventDefault();
}

const point = $derived(at !== null && at < count ? at : null);
const heading = $derived.by(() => {
	const raw = point === null ? undefined : props.x?.[point];
	if (raw === undefined) return '';
	return typeof raw === 'string' && /^\d{4}-\d\d-\d\dT/.test(raw) && !Number.isNaN(Date.parse(raw)) ? fullTime(raw) : labels[point as number];
});
const table = $derived({
	columns: [...(props.x ? [{ key: ' ', label: '' }] : []), ...props.series.map((s) => ({ key: s.name, label: s.name + (props.unit ? ` (${props.unit})` : '') }))],
	rows: Array.from({ length: count }, (_, i) => [...(props.x ? [labels[i] ?? null] : []), ...props.series.map((s) => s.values[i] ?? null)]),
});
</script>

{#if asTable}
	<DataTable props={table} />
{:else if props.kind === 'spark'}
	<div class="sparks">
		{#each props.series as series}
			<span class="name">{series.name}</span>
			<Spark values={series.values} height={30} />
			<span class="last">{show(series.values[lastKnown(series.values)])}{unit}</span>
		{/each}
	</div>
{:else}
	{#if props.series.length > 1}
		<div class="legend">
			{#each props.series as series, i}
				<span><i class:bar={bars} style:background={colour(i)}></i>{series.name}</span>
			{/each}
		</div>
	{/if}
	<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
	<div
		class="plot"
		bind:clientWidth={width}
		style:height="{HEIGHT}px"
		role="group"
		aria-label="{label}: chart, arrow keys read its values"
		tabindex="0"
		onpointermove={nearest}
		onpointerdown={nearest}
		onpointerleave={() => (at = null)}
		onblur={() => (at = null)}
		onkeydown={step}
	>
		<svg {width} height={HEIGHT} aria-hidden="true">
			{#each ticks as tick}
				<line class="grid" class:base={tick === 0} x1={left} x2={left + plotWidth} y1={y(tick)} y2={y(tick)} />
				<text class="tick" x={left - 6} y={y(tick)} dy="0.32em" text-anchor="end">{tickText(tick)}</text>
			{/each}
			{#each shown as { text, i, anchor }}
				<text class="tick" x={x(i)} y={HEIGHT - 7} text-anchor={anchor}>{text}</text>
			{/each}
			{#if bars}
				{#if point !== null}<rect class="slot" x={left + slot * point} y={TOP} width={slot} height={HEIGHT - TOP - BOTTOM} />{/if}
				{#each props.series as series, s}
					{#each series.values as v, i}
						{#if v}<path d={barPath(s, i, v)} fill={colour(s)} />{/if}
					{/each}
				{/each}
			{:else}
				{#if point !== null}<line class="cross" x1={x(point)} x2={x(point)} y1={TOP} y2={HEIGHT - BOTTOM} />{/if}
				{#each lines as l, s}
					<path class="line" d={l.path} stroke={colour(s)} />
					{#each l.alone as i}<circle class="dot" cx={x(i)} cy={y(props.series[s].values[i] as number)} r="4" fill={colour(s)} />{/each}
					{#if l.last >= 0 && point === null}<circle class="dot" cx={x(l.last)} cy={l.end} r="4" fill={colour(s)} />{/if}
					{#if named && l.last === count - 1}<text class="end" x={x(l.last) + 9} y={l.end} dy="0.32em">{l.name.length > 16 ? `${l.name.slice(0, 15)}…` : l.name}</text>{/if}
				{/each}
				{#if point !== null}
					{#each props.series as series, s}
						{@const v = series.values[point]}
						{#if v !== null && v !== undefined}<circle class="dot" cx={x(point)} cy={y(v)} r="4.5" fill={colour(s)} />{/if}
					{/each}
				{/if}
			{/if}
		</svg>
		{#if point !== null}
			<div class="tip" class:flip={x(point) > width / 2} style:left="{x(point)}px" role="status">
				{#if heading}<div class="when">{heading}</div>{/if}
				{#each props.series as series, i}
					<div class="reading">
						{#if props.series.length > 1}<i class:bar={bars} style:background={colour(i)}></i>{/if}
						<strong>{series.values[point] === null || series.values[point] === undefined ? 'no data' : show(series.values[point]) + unit}</strong>
						{#if props.series.length > 1}<span>{series.name}</span>{/if}
					</div>
				{/each}
			</div>
		{/if}
	</div>
{/if}
<div class="tools">
	{#if props.unit && !asTable && props.kind !== 'spark'}<span>in {props.unit}</span>{/if}
	<button onclick={() => (asTable = !asTable)}>{asTable ? 'Chart' : 'Table'}</button>
</div>

<style>
	.legend { display: flex; flex-wrap: wrap; gap: 0.15rem 0.9rem; font-size: 0.78rem; color: var(--text-muted); margin-bottom: 0.35rem; }
	.legend span { display: inline-flex; align-items: center; gap: 0.35rem; overflow-wrap: anywhere; }
	i { width: 14px; height: 3px; border-radius: 2px; flex: none; }
	i.bar { width: 10px; height: 10px; }
	.plot { position: relative; touch-action: pan-y; border-radius: 4px; }
	.plot:focus-visible { outline: 2px solid var(--primary); outline-offset: 2px; }
	svg { display: block; }
	.grid { stroke: var(--border); stroke-width: 1; }
	.grid.base { stroke: var(--text-light); }
	.cross { stroke: var(--text-light); stroke-width: 1; }
	.slot { fill: var(--text); opacity: 0.06; }
	.tick { fill: var(--text-muted); font-size: 11px; font-variant-numeric: tabular-nums; }
	.end { fill: var(--text); font-size: 11px; font-weight: 550; }
	.line { fill: none; stroke-width: 2; stroke-linejoin: round; stroke-linecap: round; }
	.dot { stroke: var(--surface); stroke-width: 2; }
	.tip {
		position: absolute;
		top: 4px;
		margin-left: 10px;
		padding: 0.4rem 0.6rem;
		max-width: 14rem;
		background: var(--surface-raised);
		border: 1px solid var(--border);
		border-radius: 6px;
		box-shadow: var(--shadow-lg);
		font-size: 0.78rem;
		line-height: 1.45;
		pointer-events: none;
		z-index: 2;
	}
	.tip.flip { transform: translateX(-100%); margin-left: -10px; }
	.when { color: var(--text-muted); font-size: 0.72rem; }
	.reading { display: flex; align-items: center; gap: 0.4rem; }
	.reading strong { white-space: nowrap; }
	.reading span { color: var(--text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.sparks { display: grid; grid-template-columns: minmax(0, max-content) minmax(3rem, 1fr) auto; gap: 0.5rem 0.9rem; align-items: center; font-size: 0.85rem; }
	.sparks .name { overflow-wrap: anywhere; }
	.sparks .last { font-weight: 650; text-align: right; white-space: nowrap; }
	.tools { display: flex; justify-content: flex-end; align-items: center; gap: 0.75rem; font-size: 0.75rem; color: var(--text-muted); margin-top: 0.15rem; }
	.tools span { margin-right: auto; }
	.tools button { color: var(--text-muted); font-size: 0.75rem; padding: 0.3rem 0.4rem; margin-right: -0.4rem; min-height: 24px; }
	.tools button:hover { color: var(--text); text-decoration: underline; }
</style>
