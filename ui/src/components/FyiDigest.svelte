<script lang="ts">
import { api } from '../lib/api.js';
import type { Attention, FyiItem } from '../lib/types.js';

/**
 * Recent FYI mail to a human, by day. It is filed straight to their archives,
 * so it never shows in the inbox below; this is where it can be skimmed.
 */
const { name }: { name: string } = $props();

const OPEN_KEY = 'teamos-fyi-open';

let digest = $state<Attention | null>(null);
let open = $state(stored());

function stored(): boolean {
	try {
		return localStorage.getItem(OPEN_KEY) === '1';
	} catch {
		return false;
	}
}

function remember(isOpen: boolean) {
	open = isOpen;
	try {
		localStorage.setItem(OPEN_KEY, isOpen ? '1' : '0');
	} catch {
		// Storage blocked: it stays as it is until the next visit.
	}
}

$effect(() => {
	const member = name;
	api
		.attention(member)
		.then((a) => {
			if (member === name) digest = a;
		})
		.catch(() => {
			/* the mailbox below still works, and holds the same messages */
		});
});

const dayOf = (iso: string) =>
	new Date(iso).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });

/** Grouped by the local day it was sent, newest day first. */
const days = $derived.by(() => {
	const groups: { day: string; items: FyiItem[] }[] = [];
	for (const item of digest?.fyi ?? []) {
		const day = dayOf(item.sentAt);
		const last = groups[groups.length - 1];
		if (last && last.day === day) last.items.push(item);
		else groups.push({ day, items: [item] });
	}
	return groups;
});

const today = $derived(days.find((g) => g.day === dayOf(new Date().toISOString()))?.items.length ?? 0);

function time(iso: string): string {
	return iso ? new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : '';
}
</script>

{#if digest && digest.fyi.length > 0}
	<details class="digest" {open} ontoggle={(e) => remember(e.currentTarget.open)}>
		<summary>
			FYI
			<span class="count">{digest.fyi.length}</span>
			<span class="muted">last {digest.fyiDays} days{today ? `, ${today} today` : ''}</span>
		</summary>
		{#each days as group, i (group.day)}
			<details class="day" open={i === 0}>
				<summary>{group.day} <span class="count">{group.items.length}</span></summary>
				{#each group.items as item (item.id)}
					<a class="fyi" href="#/member/{encodeURIComponent(name)}?msg={encodeURIComponent(item.id)}">
						<span class="fyi-time">{time(item.sentAt)}</span>
						<span class="fyi-from">{item.from}</span>
						<span class="fyi-subject">{item.subject}</span>
						<span class="fyi-preview">{item.preview}</span>
					</a>
				{/each}
			</details>
		{/each}
	</details>
{/if}

<style>
	.digest {
		border: 1px solid var(--border);
		border-radius: var(--radius);
		background: var(--bg);
		margin-bottom: 0.75rem;
		padding: 0 0.5rem;
	}
	.digest[open] { padding-bottom: 0.25rem; }
	summary { cursor: pointer; font-size: 0.82rem; font-weight: 600; padding: 0.45rem 0.25rem; }
	.muted { font-size: 0.75rem; font-weight: 500; color: var(--text-muted); }
	.day {
		border: 1px solid var(--border);
		border-radius: var(--radius);
		background: var(--surface);
		margin-bottom: 0.375rem;
	}
	.day summary { padding: 0.4rem 0.7rem; }
	.count {
		font-size: 0.65rem;
		font-weight: 700;
		padding: 0.02rem 0.35rem;
		border-radius: 99px;
		background: var(--border);
		color: var(--text-muted);
	}
	.fyi {
		display: flex;
		gap: 0.6rem;
		align-items: baseline;
		padding: 0.3rem 0.7rem;
		border-top: 1px solid var(--border);
		font-size: 0.78rem;
		color: var(--text);
	}
	.fyi:hover { background: var(--surface-raised); text-decoration: none; }
	.fyi-time { color: var(--text-light); flex-shrink: 0; width: 4.5rem; }
	.fyi-from { color: var(--text-muted); flex-shrink: 0; font-weight: 600; }
	.fyi-subject { flex-shrink: 0; max-width: 40%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.fyi-preview {
		flex: 1;
		min-width: 0;
		color: var(--text-light);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	@media (max-width: 640px) {
		.fyi { flex-wrap: wrap; gap: 0 0.6rem; padding: 0.4rem 0.7rem; }
		.fyi-subject { max-width: none; flex: 1 1 100%; white-space: normal; order: 1; }
		.fyi-preview { flex-basis: 100%; order: 2; }
	}
</style>
