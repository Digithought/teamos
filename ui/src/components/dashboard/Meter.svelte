<script lang="ts">
import './theme.css';
import { clock } from '../../lib/clock.svelte.js';
import { ago, countdown, fullTime, type ItemStatus, show } from '../../lib/dashboards.js';
import StatusMark from './StatusMark.svelte';

interface Limits {
	max?: number;
	unit?: string;
	warnAt?: number;
	troubleAt?: number;
}
interface Item extends Limits {
	label: string;
	detail?: string;
	value: number;
	pace?: string;
	note?: string;
	resets?: string;
	status?: ItemStatus;
}
const { props }: { props: Limits & { items: Item[] } } = $props();

const rows = $derived(
	props.items.map((item) => {
		const unit = item.unit ?? props.unit ?? (item.max === undefined && props.max === undefined ? '%' : undefined);
		const max = item.max ?? props.max ?? 100;
		const troubleAt = item.troubleAt ?? props.troubleAt;
		const warnAt = item.warnAt ?? props.warnAt;
		let status = item.status;
		if (!status && troubleAt !== undefined && item.value >= troubleAt) status = 'trouble';
		if (!status && warnAt !== undefined && item.value >= warnAt) status = 'watch';
		return {
			...item,
			status,
			fill: max > 0 ? Math.min(100, Math.max(0, (item.value / max) * 100)) : 0,
			value: unit === '%' && max === 100 ? `${show(item.value)}%` : `${show(item.value)} of ${show(max)}${unit ? ` ${unit}` : ''}`,
			loud: status === 'watch' || status === 'trouble',
		};
	}),
);
</script>

<div class="meters" class:roomy={rows.some((row) => row.pace)}>
	{#each rows as row}
		<div class="row {row.status ?? ''}">
			<div class="top" class:paced={row.pace}>
				<div class="who">
					<span class="label">{row.label}</span>
					{#if row.loud && row.status}<StatusMark status={row.status} />{/if}
				</div>
				{#if row.pace}<span class="pace">{row.pace}</span>{/if}
				<span class="value">{row.value}</span>
				{#if row.detail}<span class="detail">{row.detail}</span>{/if}
			</div>
			<div class="track" role="meter" aria-label={row.label} aria-valuenow={row.fill} aria-valuemin="0" aria-valuemax="100" aria-valuetext={row.pace ? `${row.value}, ${row.pace}` : row.value}>
				<div class="fill" style:width="{row.fill}%"></div>
			</div>
			{#if row.note || row.resets}
				<div class="under">
					{#if row.note}<span>{row.note}</span>{/if}
					{#if row.resets}
						{@const left = Date.parse(row.resets) - clock.now}
						<span class="resets">
							{left > 0 ? 'resets' : 'reset'}
							<time datetime={row.resets}>{fullTime(row.resets)}</time>
							<span class="wait">({left > 0 ? `in ${countdown(left)}` : ago(row.resets, clock.now)})</span>
						</span>
					{/if}
				</div>
			{/if}
		</div>
	{:else}
		<p class="none">Nothing to show</p>
	{/each}
</div>

<style>
	.meters { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 15rem), 1fr)); gap: 1rem 1.5rem; }
	/* Wide enough for a label, its status, the pace and the value side by side. */
	.meters.roomy { grid-template-columns: repeat(auto-fill, minmax(min(100%, 24rem), 1fr)); }
	.row { --fill: var(--dash-1); min-width: 0; container-type: inline-size; }
	.row.watch { --fill: var(--dash-watch); }
	.row.trouble { --fill: var(--dash-trouble); }
	.top {
		display: grid;
		grid-template: 'who value' 'detail detail' 'pace pace' / minmax(0, 1fr) auto;
		align-items: center;
		column-gap: 0.5rem;
		margin-bottom: 0.3rem;
		line-height: 1.3;
	}
	.who { grid-area: who; display: flex; align-items: center; gap: 0.5rem; min-width: 0; }
	.detail { grid-area: detail; font-size: 0.75rem; color: var(--text-muted); overflow-wrap: anywhere; }
	.pace { grid-area: pace; font-size: 0.8rem; color: var(--text-muted); text-align: center; overflow-wrap: anywhere; }
	.label { font-size: 0.85rem; font-weight: 600; overflow-wrap: anywhere; min-width: 0; }
	.value { grid-area: value; justify-self: end; text-align: right; font-size: 0.95rem; font-weight: 650; max-width: 60cqw; overflow-wrap: break-word; }
	.track { height: 8px; border-radius: 4px; overflow: hidden; background: color-mix(in srgb, var(--fill) 20%, var(--surface)); }
	.fill { height: 100%; border-radius: 0 4px 4px 0; background: var(--fill); }
	.under { font-size: 0.75rem; color: var(--text-muted); margin-top: 0.25rem; line-height: 1.4; }
	.under > span { display: block; overflow-wrap: anywhere; }
	time, .wait { white-space: nowrap; }
	@container (min-width: 20rem) {
		/* Equal sides keep the pace in the middle of the bar; one that needs more room pushes it over, up to a point. */
		.paced { grid-template: 'who pace value' 'detail detail detail' / 1fr auto 1fr; }
		.paced .who, .paced .value { min-width: auto; max-width: 36cqw; }
		.paced .label { overflow-wrap: break-word; }
	}
	@container (min-width: 28rem) {
		.under { display: flex; justify-content: space-between; gap: 0.75rem; }
		.resets { flex: none; margin-left: auto; }
	}
	.none { color: var(--text-muted); font-size: 0.875rem; }
</style>
