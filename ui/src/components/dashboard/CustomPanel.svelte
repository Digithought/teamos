<script lang="ts">
import './theme.css';
import { api } from '../../lib/api.js';
import type { PanelView } from '../../lib/dashboards.js';
import { frameDocument, SANDBOX, themeCss } from '../../lib/frame.js';

const { member, panel }: { member: string; panel: PanelView } = $props();

let frame = $state<HTMLIFrameElement>();
let source = $state<string | null>(null);
let width = $state(0);
let measured = $state(80);
let failure = $state<string | null>(null);
let ready = $state(false);

const name = $derived(panel.component?.name ?? '');
const rev = $derived(panel.component?.rev);
const data = $derived({ props: panel.props ?? {}, feeds: panel.feeds ?? {} });
/** Compared as text, since every poll brings new objects with mostly the same values. */
const dataKey = $derived(JSON.stringify(data));

// A new frame only when the component itself changes; values go to the one that's running.
$effect(() => {
	const asked = `${name} ${rev}`;
	api.dashboardComponent(member, name).then(
		({ html }) => {
			if (asked !== `${name} ${rev}`) return;
			ready = false;
			failure = null;
			source = frameDocument(html, data, themeCss());
		},
		(err) => {
			if (asked === `${name} ${rev}`) failure = err.message;
		},
	);
});

$effect(() => {
	if (ready && dataKey) frame?.contentWindow?.postMessage(JSON.parse(dataKey), '*');
});

$effect(() => {
	if (ready && width > 0) frame?.contentWindow?.postMessage({ width }, '*');
});

$effect(() => {
	const dark = matchMedia('(prefers-color-scheme: dark)');
	const retheme = () => frame?.contentWindow?.postMessage({ theme: themeCss() }, '*');
	dark.addEventListener('change', retheme);
	return () => dark.removeEventListener('change', retheme);
});

/** Everything here comes from the component, so it's believed only as far as a size and a line of text. */
function hear(e: MessageEvent) {
	if (!frame || e.source !== frame.contentWindow || typeof e.data !== 'object' || e.data === null) return;
	const { ready: up, height, error } = e.data;
	if (up === true) ready = true;
	if (typeof height === 'number' && Number.isFinite(height)) measured = Math.min(4000, Math.max(20, height));
	if (typeof error === 'string') failure = error.slice(0, 500);
}
</script>

<svelte:window onmessage={hear} />

{#if source !== null}
	<iframe
		bind:this={frame}
		bind:clientWidth={width}
		title={panel.title ?? panel.id}
		sandbox={SANDBOX}
		referrerpolicy="no-referrer"
		srcdoc={source}
		style:height="{panel.height ?? measured}px"
	></iframe>
{:else if !failure}
	<p class="wait">Loading…</p>
{/if}
{#if failure}<p class="failure">{name}: {failure}</p>{/if}

<style>
	iframe { display: block; width: 100%; border: none; background: transparent; }
	.wait { color: var(--text-muted); font-size: 0.875rem; }
	.failure { color: var(--danger); font-size: 0.8rem; overflow-wrap: anywhere; margin-top: 0.4rem; }
</style>
