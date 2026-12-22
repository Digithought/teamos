<script lang="ts">
import { clock } from '../../lib/clock.svelte.js';
import { ago, fullTime, type ItemStatus, type Scalar, show, STATUS_LABEL } from '../../lib/dashboards.js';
import StatusMark from './StatusMark.svelte';

interface Column {
	key: string;
	label?: string;
	align?: 'left' | 'right';
	format?: 'number' | 'ago' | 'status';
}
type Row = (Scalar | null)[] | Record<string, unknown>;
const { props }: { props: { columns: (string | Column)[]; rows: Row[]; empty?: string } } = $props();

const isScalar = (v: unknown): v is Scalar => ['string', 'number', 'boolean'].includes(typeof v);
const columns = $derived(
	props.columns.map((c, i) => {
		const column: Column = typeof c === 'string' ? { key: c } : c;
		const cells = props.rows.map((row): Scalar | null => {
			const v = Array.isArray(row) ? row[i] : Object.hasOwn(row, column.key) ? row[column.key] : null;
			return isScalar(v) ? v : null;
		});
		const known = cells.filter((v) => v !== null && v !== '');
		const numeric = known.length > 0 && known.every((v) => typeof v === 'number');
		return { ...column, cells, right: column.align ? column.align === 'right' : numeric };
	}),
);
const isDate = (v: Scalar | null): v is string => typeof v === 'string' && !Number.isNaN(Date.parse(v));
const isStatus = (v: Scalar | null): v is ItemStatus => typeof v === 'string' && Object.hasOwn(STATUS_LABEL, v);
</script>

{#if props.rows.length === 0}
	<p class="empty">{props.empty ?? 'Nothing here'}</p>
{:else}
	<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
	<div class="scroll" role="region" aria-label="Table" tabindex="0">
		<table>
			<thead>
				<tr>{#each columns as column}<th class:right={column.right} scope="col">{column.label ?? column.key}</th>{/each}</tr>
			</thead>
			<tbody>
				{#each props.rows as _, r}
					<tr>
						{#each columns as column}
							{@const v = column.cells[r]}
							<td class:right={column.right}>
								{#if column.format === 'status' && isStatus(v)}
									<StatusMark status={v} />
								{:else if column.format === 'ago' && isDate(v)}
									<span title={fullTime(v)}>{ago(v, clock.now)}</span>
								{:else}{show(v)}{/if}
							</td>
						{/each}
					</tr>
				{/each}
			</tbody>
		</table>
	</div>
{/if}

<style>
	.scroll { overflow-x: auto; max-height: 30rem; }
	table { border-collapse: collapse; width: 100%; font-size: 0.84rem; line-height: 1.4; }
	th { text-align: left; font-size: 0.75rem; font-weight: 600; color: var(--text-muted); white-space: nowrap; position: sticky; top: 0; background: var(--surface); }
	th, td { padding: 0.4rem 1.25rem 0.4rem 0; border-bottom: 1px solid var(--border); vertical-align: top; }
	th:last-child, td:last-child { padding-right: 0; }
	tbody tr:last-child td { border-bottom: none; }
	td { font-variant-numeric: tabular-nums; min-width: 3rem; overflow-wrap: break-word; }
	.right { text-align: right; }
	.empty { color: var(--text-muted); font-size: 0.875rem; }
</style>
