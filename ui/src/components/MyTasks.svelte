<script lang="ts">
import { api } from '../lib/api.js';
import { identity } from '../lib/identity.svelte.js';
import { byUrgency, myTasks, questionAsTodo } from '../lib/tasks.svelte.js';
import type { MemberSummary, TodoItem } from '../lib/types.js';
import TodoItemCard from './TodoItemCard.svelte';
import TodoList from './TodoList.svelte';

/**
 * A human's own task list: what members asked them for, and what they noted
 * themselves. Questions sent as `ask: decide` before there were assigned tasks
 * show here too until the migration has turned them into tasks.
 */

let members = $state<MemberSummary[]>([]);
/** Whose list was picked by hand; until then it is the viewer's own. */
let picked = $state<string | null>(null);
let items = $state<TodoItem[] | null>(null);
let questions = $state<TodoItem[]>([]);
let error = $state<string | null>(null);
let ready = $state(false);

const humans = $derived(members.filter((m) => m.type === 'human').map((m) => m.name));
const who = $derived(picked ?? humans.find((h) => h === identity.name) ?? humans[0] ?? null);

$effect(() => {
	api
		.members()
		.then((m) => (members = m))
		.catch((err) => (error = err instanceof Error ? err.message : String(err)))
		.finally(() => (ready = true));
});

async function load(name: string) {
	try {
		const [todos, attention] = await Promise.all([api.todos(name), api.attention(name)]);
		if (who !== name) return;
		items = todos.items;
		questions = attention.needs.map(questionAsTodo).sort(byUrgency);
		error = null;
	} catch (err) {
		if (who === name) error = err instanceof Error ? err.message : String(err);
	}
}

$effect(() => {
	const name = who;
	if (!name) return;
	items = null;
	void load(name);
	// Members add to it while the page sits open on a phone.
	const onVisible = () => {
		if (document.visibilityState === 'visible') void load(name);
	};
	document.addEventListener('visibilitychange', onVisible);
	return () => document.removeEventListener('visibilitychange', onVisible);
});

async function changed() {
	if (who) await load(who);
	void myTasks.refresh();
}
</script>

<div class="tasks">
	<div class="header">
		<h1 class="title">My tasks</h1>
		{#if humans.length > 1}
			<select value={who} onchange={(e) => (picked = e.currentTarget.value)} aria-label="Whose tasks">
				{#each humans as h}<option value={h}>{h}</option>{/each}
			</select>
		{/if}
	</div>

	{#if error}<div class="error" role="alert">{error}</div>{/if}

	{#if !who && ready}
		<div class="empty">No human members in members.json.</div>
	{:else if who && items}
		<p class="hint">
			Your answer goes to whoever asked, and closes the task. Where there is a default, they go ahead with it after
			its date if you say nothing.
		</p>
		{#if questions.length > 0}
			<section class="questions">
				<h3 class="heading">Asked by message</h3>
				{#each questions as item (item.id)}
					<TodoItemCard owner={who} {item} {members} onchanged={changed} question />
				{/each}
			</section>
		{/if}
		{#key who}
			<TodoList
				owner={who}
				{items}
				{members}
				onchanged={changed}
				empty={questions.length > 0 ? 'Nothing else on the list.' : 'Nothing is waiting on you.'}
			/>
		{/key}
	{:else if !error}
		<div class="empty">Loading...</div>
	{/if}
</div>

<style>
	.tasks { max-width: 800px; }
	.header { display: flex; align-items: center; gap: 1rem; margin-bottom: 0.25rem; }
	.title { font-size: 1.25rem; font-weight: 700; }
	.header select { padding: 0.25rem 0.5rem; font-size: 0.85rem; }
	.hint { font-size: 0.8rem; color: var(--text-muted); margin-bottom: 0.75rem; }
	.questions { margin-bottom: 1.25rem; }
	.heading {
		font-size: 0.75rem;
		font-weight: 700;
		text-transform: uppercase;
		letter-spacing: 0.04em;
		color: var(--text-muted);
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
</style>
