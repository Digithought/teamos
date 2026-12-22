<script lang="ts">
import './theme.css';
import { type ItemStatus, STATUS_LABEL } from '../../lib/dashboards.js';

/** A status as a shape, a colour and a word. `quiet` leaves the word to screen readers and the tooltip. */
const { status, quiet = false }: { status: ItemStatus; quiet?: boolean } = $props();
</script>

<span class="status {status}" title={quiet ? STATUS_LABEL[status] : undefined}>
	<svg viewBox="0 0 16 16" aria-hidden="true">
		{#if status === 'watch'}
			<path class="fill" d="M8 1.5 15 14.2H1z" />
			<path class="mark dark" d="M8 6v4M8 12v.2" />
		{:else if status === 'trouble'}
			<path class="fill" d="M5 1h6l4 4v6l-4 4H5l-4-4V5z" />
			<path class="mark" d="M8 4.4v4.4M8 11.4v.2" />
		{:else if status === 'paused'}
			<circle class="fill" cx="8" cy="8" r="7" />
			<path class="mark" d="M6.2 5.4v5.2M9.8 5.4v5.2" />
		{:else}
			<circle class="fill" cx="8" cy="8" r="7" />
			<path class="mark" d="m5 8.2 2.2 2.2L11.2 6" />
		{/if}
	</svg>
	<span class:hidden={quiet}>{STATUS_LABEL[status]}</span>
</span>

<style>
	.status {
		display: inline-flex;
		align-items: center;
		gap: 0.3rem;
		font-size: 0.75rem;
		font-weight: 600;
		color: var(--text-muted);
		white-space: nowrap;
	}
	svg { width: 1.05em; height: 1.05em; flex: none; overflow: visible; }
	.fill { fill: var(--dash-ok); stroke-linejoin: round; }
	.watch .fill { fill: var(--dash-watch); }
	.trouble .fill { fill: var(--dash-trouble); }
	.paused .fill { fill: var(--dash-idle); }
	.watch, .trouble { color: var(--text); }
	.mark { fill: none; stroke: #fff; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
	.mark.dark { stroke: #3b2a00; }
	.hidden {
		position: absolute;
		width: 1px;
		height: 1px;
		overflow: hidden;
		clip-path: inset(50%);
	}
</style>
