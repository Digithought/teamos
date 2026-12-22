<script lang="ts">
import './theme.css';
import { clock } from '../../lib/clock.svelte.js';
import { ago, fullTime, type ItemStatus, show, span } from '../../lib/dashboards.js';
import StatusMark from './StatusMark.svelte';

interface Limits {
	max?: number;
	unit?: string;
	warnAt?: number;
	troubleAt?: number;
}
interface Item extends Limits {
	label: string;
	value: number;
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

<div class="meters">
	{#each rows as row}
		<div class="row {row.status ?? ''}">
			<div class="top">
				<span class="label">{row.label}</span>
				{#if row.loud && row.status}<StatusMark status={row.status} />{/if}
				<span class="value">{row.value}</span>
			</div>
			<div class="track" role="meter" aria-label={row.label} aria-valuenow={row.fill} aria-valuemin="0" aria-valuemax="100" aria-valuetext={row.value}>
				<div class="fill" style:width="{row.fill}%"></div>
			</div>
			{#if row.note || row.resets}
				<div class="under">
					<span>{row.note ?? ''}</span>
					{#if row.resets}
						<span class="resets" title={fullTime(row.resets)}>
							{Date.parse(row.resets) > clock.now ? `resets in ${span(Date.parse(row.resets) - clock.now)}` : `reset ${ago(row.resets, clock.now)}`}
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
	.row { --fill: var(--dash-1); min-width: 0; }
	.row.watch { --fill: var(--dash-watch); }
	.row.trouble { --fill: var(--dash-trouble); }
	.top { display: flex; align-items: center; gap: 0.5rem; margin-bottom: 0.3rem; line-height: 1.3; }
	.label { font-size: 0.85rem; font-weight: 600; overflow-wrap: anywhere; min-width: 0; }
	.value { margin-left: auto; font-size: 0.95rem; font-weight: 650; white-space: nowrap; }
	.track { height: 8px; border-radius: 4px; overflow: hidden; background: color-mix(in srgb, var(--fill) 20%, var(--surface)); }
	.fill { height: 100%; border-radius: 0 4px 4px 0; background: var(--fill); }
	.under { display: flex; justify-content: space-between; gap: 0.75rem; font-size: 0.75rem; color: var(--text-muted); margin-top: 0.25rem; line-height: 1.4; }
	.under span { overflow-wrap: anywhere; }
	.resets { white-space: nowrap; }
	.none { color: var(--text-muted); font-size: 0.875rem; }
</style>
