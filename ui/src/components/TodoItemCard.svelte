<script lang="ts">
import { tick } from 'svelte';
import { api } from '../lib/api.js';
import { identity } from '../lib/identity.svelte.js';
import { chatAbout } from '../lib/tasks.svelte.js';
import { PRIORITIES, type MemberSummary, type Priority, type TodoItem } from '../lib/types.js';
import Markdown from './dashboard/Markdown.svelte';

/**
 * One item on a member's list, the same on My tasks and on every Todos tab.
 *
 * An item with `from` was assigned: whoever owns the list answers it, and the
 * answer goes to the asker. Agents answer theirs in their own cycles, so on an
 * agent's list only the asker's Withdraw is offered.
 */
const {
	owner,
	item,
	members,
	onchanged,
	question = false,
}: {
	owner: string;
	item: TodoItem;
	members: MemberSummary[];
	onchanged: () => void | Promise<void>;
	/** An old `ask: decide` with no task behind it: `item.id` is the message, and a reply answers it. */
	question?: boolean;
} = $props();

const PRIORITY_LABELS: Record<Priority, string> = {
	pressing: 'pressing',
	today: 'today',
	thisWeek: 'this week',
	later: 'later',
};

let answering = $state(false);
let answer = $state('');
let busy = $state(false);
let error = $state<string | null>(null);
let expanded = $state(false);
let answerEl = $state<HTMLTextAreaElement | null>(null);

const typeOf = (name: string) => members.find((m) => m.name === name)?.type;
const ownerIsHuman = $derived(typeOf(owner) === 'human');
const canAnswer = $derived(!!item.from && ownerIsHuman);
const canWithdraw = $derived(!!item.from && item.from === identity.name && !question);
/** Who to talk to about it: the asker, or the owner of an item nobody assigned. */
const partner = $derived(item.from ?? owner);
const canChat = $derived(typeOf(partner) === 'ai' && partner !== identity.name);
const text = $derived([item.description, item.notes].filter(Boolean).join('\n\n'));
const isLong = $derived(text.length > 320 || text.split('\n').length > 5);

async function run(action: () => Promise<unknown>) {
	busy = true;
	error = null;
	try {
		await action();
		await onchanged();
	} catch (err) {
		error = err instanceof Error ? err.message : String(err);
	} finally {
		busy = false;
	}
}

async function openAnswer() {
	answering = true;
	await tick();
	answerEl?.focus();
}

function complete(body?: string) {
	return run(() =>
		question
			? api.sendMessage({ from: owner, to: [item.from ?? ''], replyTo: item.id, body: body ?? '' })
			: api.completeTodo(owner, item.id, identity.name ?? undefined, body),
	);
}

function sendAnswer() {
	if (answer.trim() && !busy) void complete(answer.trim());
}

function withdraw() {
	if (!window.confirm(`Take "${item.title}" back off ${owner}'s list?`)) return;
	void run(() => api.withdrawTodo(owner, item.id, item.from ?? '', 'No longer needed.'));
}

function onKeydown(e: KeyboardEvent) {
	if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) sendAnswer();
	if (e.key === 'Escape' && !answer.trim()) answering = false;
}

function shortDate(iso: string): string {
	const t = new Date(iso);
	return Number.isNaN(t.getTime()) ? iso : t.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}
</script>

<article
	class="item"
	class:assigned={!!item.from}
	class:overdue={item.overdue}
	class:blocked={item.status === 'blocked'}
	aria-label={item.title}
>
	<div class="top">
		<h4 class="item-title">{item.title}</h4>
		{#if item.urgent}<span class="tag urgent">urgent</span>{/if}
		{#if item.overdue}<span class="tag late">overdue</span>{/if}
		{#if item.status === 'blocked'}<span class="tag blocked">blocked</span>{/if}
		{#if item.projectCode}<span class="tag">{item.projectCode}</span>{/if}
		{#if item.effort}<span class="tag" title="Effort for the cycle that handles this">effort: {item.effort}</span>{/if}
		{#if item.mainLoop}<span class="tag" title="The lanes leave this to the main loop">main loop</span>{/if}
	</div>

	{#if item.from || item.createdAt}
		<div class="meta">
			{#if item.from}<span>from <strong>{item.from}</strong></span>{/if}
			{#if item.createdAt}<span>{shortDate(item.createdAt)}</span>{/if}
		</div>
	{/if}

	{#if text}
		<div class="text" class:clamped={isLong && !expanded}><Markdown {text} /></div>
		{#if isLong}
			<button class="more" onclick={() => (expanded = !expanded)}>{expanded ? 'Show less' : 'Show all'}</button>
		{/if}
	{/if}

	{#if item.default}
		<div class="default">
			<strong>{item.overdue ? `No answer by ${item.defaultBy}, so:` : `If no answer by ${item.defaultBy}:`}</strong>
			{item.default}
		</div>
	{/if}

	{#if answering}
		<div class="answer">
			<textarea
				bind:this={answerEl}
				bind:value={answer}
				onkeydown={onKeydown}
				rows="3"
				placeholder={`Your answer to ${item.from}`}
				aria-label={`Your answer to ${item.from}`}
				disabled={busy}
			></textarea>
			<div class="actions">
				<button class="btn primary" onclick={sendAnswer} disabled={busy || !answer.trim()}>
					{busy ? 'Sending...' : 'Send answer'}
				</button>
				<button class="btn" onclick={() => (answering = false)} disabled={busy}>Cancel</button>
			</div>
		</div>
	{/if}

	{#if error}<div class="error" role="alert">{error}</div>{/if}

	{#if !answering}
		<div class="actions">
			{#if canAnswer}
				<button class="btn primary" onclick={openAnswer} disabled={busy}>Answer</button>
				<button
					class="btn"
					onclick={() => complete('Done.')}
					disabled={busy}
					title={`Finish it and tell ${item.from} it is done`}>Done</button
				>
			{:else if !item.from && ownerIsHuman}
				<button class="btn primary" onclick={() => complete()} disabled={busy}>Done</button>
			{/if}
			{#if canChat}
				<button
					class="btn"
					onclick={() =>
						chatAbout.open(partner, question ? { messageId: item.id } : { member: owner, todoId: item.id })}
					title={`Talk to ${partner} about it`}>Chat about this</button
				>
			{/if}
			{#if item.messageId}
				<a class="btn" href="#/member/{encodeURIComponent(owner)}?msg={encodeURIComponent(item.messageId)}">Open thread</a>
			{/if}
			{#if canWithdraw}
				<button class="btn danger" onclick={withdraw} disabled={busy}>Withdraw</button>
			{:else if !item.from && !ownerIsHuman}
				<button class="btn danger" onclick={() => run(() => api.removeTodo(owner, item.id))} disabled={busy}>Remove</button>
			{/if}
			{#if !question}
				<select
					class="priority"
					value={item.priority}
					onchange={(e) => {
						const priority = e.currentTarget.value as Priority;
						void run(() => api.updateTodo(owner, item.id, { priority }));
					}}
					disabled={busy}
					aria-label="Priority"
				>
					{#each PRIORITIES as p}<option value={p}>{PRIORITY_LABELS[p]}</option>{/each}
				</select>
			{/if}
		</div>
	{/if}
</article>

<style>
	.item {
		padding: 0.625rem 0.75rem;
		border: 1px solid var(--border);
		border-radius: var(--radius);
		background: var(--surface);
		margin-bottom: 0.5rem;
	}
	.item.assigned { border-left: 3px solid var(--primary); }
	.item.overdue, .item.blocked { border-left: 3px solid var(--danger); }
	.top { display: flex; align-items: center; gap: 0.4rem; flex-wrap: wrap; }
	.item-title { font-size: 0.9rem; font-weight: 600; line-height: 1.4; overflow-wrap: anywhere; }
	.tag {
		font-size: 0.65rem;
		font-weight: 700;
		padding: 0.06rem 0.4rem;
		border-radius: 99px;
		background: var(--primary-subtle);
		color: var(--primary);
		white-space: nowrap;
	}
	.tag.urgent, .tag.late { background: var(--danger); color: var(--on-primary); }
	.tag.blocked { background: var(--danger-subtle); color: var(--danger); }
	.meta { display: flex; gap: 0.6rem; font-size: 0.75rem; color: var(--text-muted); }
	.text {
		color: var(--text-muted);
		margin-top: 0.25rem;
	}
	.text :global(.md) { font-size: 0.82rem; line-height: 1.55; }
	/* A line break an agent typed is meant as one. */
	.text :global(p) { white-space: pre-line; }
	.text.clamped {
		max-height: 6.4rem;
		overflow: hidden;
		mask-image: linear-gradient(#000 60%, transparent);
	}
	.more { font-size: 0.75rem; font-weight: 600; color: var(--primary); padding: 0.15rem 0; }
	.default {
		font-size: 0.8rem;
		padding: 0.35rem 0.5rem;
		margin-top: 0.4rem;
		border-radius: var(--radius);
		background: var(--warning-subtle);
		overflow-wrap: anywhere;
	}
	.item.overdue .default { background: var(--danger-subtle); }
	.answer { margin-top: 0.5rem; }
	.answer textarea { width: 100%; min-height: 5rem; font-size: 0.9rem; background: var(--bg); }
	.actions { display: flex; align-items: center; gap: 0.4rem; flex-wrap: wrap; margin-top: 0.5rem; }
	.btn {
		padding: 0.3rem 0.7rem;
		border: 1px solid var(--border);
		border-radius: var(--radius);
		font-size: 0.78rem;
		font-weight: 600;
		line-height: 1.35;
		color: var(--text-muted);
		background: var(--surface);
		transition: all var(--transition);
	}
	.btn:hover:not(:disabled) { color: var(--text); background: var(--bg); text-decoration: none; }
	.btn:disabled { opacity: 0.5; cursor: default; }
	.btn.primary { background: var(--primary); border-color: var(--primary); color: var(--on-primary); }
	.btn.primary:hover:not(:disabled) { background: var(--primary-hover); }
	.btn.danger { color: var(--danger); }
	.btn.danger:hover:not(:disabled) { background: var(--danger-subtle); }
	.priority {
		margin-left: auto;
		padding: 0.25rem 0.4rem;
		font-size: 0.75rem;
		color: var(--text-muted);
		background: var(--bg);
	}
	.error {
		font-size: 0.8rem;
		color: var(--danger);
		background: var(--danger-subtle);
		border-radius: var(--radius);
		padding: 0.4rem 0.6rem;
		margin-top: 0.4rem;
	}
	@media (max-width: 640px) {
		.btn { padding: 0.45rem 0.8rem; }
		.priority { padding: 0.4rem; }
		/* 16px stops iOS zooming the page when the box takes focus. */
		.answer textarea { font-size: 1rem; }
	}
</style>
