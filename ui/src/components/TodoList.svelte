<script lang="ts">
import { api } from '../lib/api.js';
import { identity } from '../lib/identity.svelte.js';
import { byUrgency } from '../lib/tasks.svelte.js';
import { EFFORT_LEVELS, PRIORITIES, type Effort, type MemberSummary, type Priority, type TodoItem } from '../lib/types.js';
import TodoItemCard from './TodoItemCard.svelte';

/** A member's list, grouped by priority, with a line to add to it. */
const {
	owner,
	items,
	members,
	onchanged,
	empty = 'No todos',
}: {
	owner: string;
	items: TodoItem[];
	members: MemberSummary[];
	/** Something on the list changed: read it again. */
	onchanged: () => void | Promise<void>;
	empty?: string;
} = $props();

const HEADINGS: Record<Priority, { label: string; color: string }> = {
	pressing: { label: 'Pressing', color: 'var(--danger)' },
	today: { label: 'Today', color: 'var(--warning)' },
	thisWeek: { label: 'This week', color: 'var(--primary)' },
	later: { label: 'Later', color: 'var(--text-light)' },
};

const groups = $derived(
	PRIORITIES.map((priority) => ({
		priority,
		items: items.filter((i) => (i.priority ?? 'later') === priority).sort(byUrgency),
	})).filter((g) => g.items.length > 0),
);

const ownerIsAi = $derived(members.some((m) => m.name === owner && m.type === 'ai'));
/** Adding to an agent's list, the viewer can ask to be told the result: that makes it assigned. */
const canAssign = $derived(ownerIsAi && !!identity.name && identity.name !== owner);

let title = $state('');
let priority = $state<Priority>('today');
let effort = $state<Effort | ''>('');
let mainLoop = $state(false);
let tellMe = $state(false);
let details = $state('');
/** An assigned task has to say what is wanted: the member reads it cold, in a later cycle. */
const assigning = $derived(canAssign && tellMe);
const complete = $derived(!!title.trim() && (!assigning || !!details.trim()));
let adding = $state(false);
let error = $state<string | null>(null);

async function add() {
	if (!complete || adding) return;
	adding = true;
	error = null;
	try {
		await api.addTodo(owner, {
			title: title.trim(),
			priority,
			effort: ownerIsAi && effort ? effort : undefined,
			mainLoop: (ownerIsAi && mainLoop) || undefined,
			from: assigning ? (identity.name ?? undefined) : undefined,
			description: assigning ? details.trim() : undefined,
		});
		title = '';
		details = '';
		effort = '';
		mainLoop = false;
		await onchanged();
	} catch (err) {
		error = err instanceof Error ? err.message : String(err);
	} finally {
		adding = false;
	}
}
</script>

<form
	class="add"
	onsubmit={(e) => {
		e.preventDefault();
		void add();
	}}
>
	<input class="add-title" type="text" placeholder="New todo..." aria-label="New todo" bind:value={title} />
	<select bind:value={priority} aria-label="Priority">
		{#each PRIORITIES as p}<option value={p}>{HEADINGS[p].label}</option>{/each}
	</select>
	{#if ownerIsAi}
		<select bind:value={effort} aria-label="Effort" title="Effort for the cycle that handles this todo">
			<option value="">effort: member's</option>
			{#each EFFORT_LEVELS as level}<option value={level}>effort: {level}</option>{/each}
		</select>
		<label class="tell" title="Needs a browser, a test suite, a build or a dev server: the lanes leave it to the main loop">
			<input type="checkbox" bind:checked={mainLoop} /> Main loop only
		</label>
	{/if}
	{#if canAssign}
		<label class="tell" title={`${owner} answers you when it is done`}>
			<input type="checkbox" bind:checked={tellMe} /> Send me the result
		</label>
	{/if}
	{#if assigning}
		<textarea
			class="details"
			rows="3"
			placeholder={`What ${owner} should do, and what you want back`}
			aria-label="Details"
			bind:value={details}
		></textarea>
	{/if}
	<button class="add-btn" type="submit" disabled={adding || !complete}>Add</button>
</form>
{#if error}<div class="error" role="alert">{error}</div>{/if}

{#if groups.length === 0}
	<div class="empty">{empty}</div>
{:else}
	{#each groups as group (group.priority)}
		<section class="group">
			<h3 class="heading" style:color={HEADINGS[group.priority].color}>{HEADINGS[group.priority].label}</h3>
			{#each group.items as item (item.id)}
				<TodoItemCard {owner} {item} {members} {onchanged} />
			{/each}
		</section>
	{/each}
{/if}

<style>
	.add { display: flex; gap: 0.5rem; margin-bottom: 1rem; align-items: center; flex-wrap: wrap; }
	.add-title { flex: 1 1 14rem; min-width: 0; }
	.add input[type='text'], .add select { font-size: 0.875rem; background: var(--bg); }
	.details { flex: 1 1 100%; font-size: 0.875rem; background: var(--bg); }
	.tell { display: flex; align-items: center; gap: 0.35rem; font-size: 0.8rem; color: var(--text-muted); }
	.add-btn {
		padding: 0.5rem 1rem;
		background: var(--primary);
		color: var(--on-primary);
		border-radius: var(--radius);
		font-weight: 600;
		font-size: 0.875rem;
		transition: background var(--transition);
	}
	.add-btn:hover:not(:disabled) { background: var(--primary-hover); }
	.add-btn:disabled { opacity: 0.5; cursor: default; }
	.group { margin-bottom: 1.25rem; }
	.group:last-child { margin-bottom: 0; }
	.heading {
		font-size: 0.75rem;
		font-weight: 700;
		text-transform: uppercase;
		letter-spacing: 0.04em;
		margin-bottom: 0.5rem;
	}
	.empty { text-align: center; padding: 2rem; color: var(--text-muted); font-style: italic; }
	.error {
		font-size: 0.8rem;
		color: var(--danger);
		background: var(--danger-subtle);
		border-radius: var(--radius);
		padding: 0.5rem 0.75rem;
		margin-bottom: 0.75rem;
	}
	@media (max-width: 640px) {
		.add-title { flex-basis: 100%; }
		.add input[type='text'], .details { font-size: 1rem; }
	}
</style>
