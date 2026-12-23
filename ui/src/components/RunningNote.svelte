<script lang="ts">
import { api } from '../lib/api.js';
import { identity } from '../lib/identity.svelte.js';
import { type MemberNotes, type RunningNote, visibleNotes } from '../lib/notes.js';
import { pollWhileVisible } from '../lib/poll.js';

const { name }: { name: string } = $props();

/** Quick while a note is on its way, so its status is worth watching. */
const WAITING_MS = 2000;
const POLL_MS = 10_000;
const MAX_CHARS = 2000;

let current = $state.raw<MemberNotes>({ run: null, notes: [], missed: [] });
let text = $state('');
let wrapUp = $state(false);
let sending = $state(false);
let error = $state('');

const live = $derived(current.run?.live ? current.run : null);
const notes = $derived(visibleNotes(current, Date.now()));

async function load() {
	current = await api.notes(name);
	return current.notes.some((n) => n.status === 'waiting') ? WAITING_MS : POLL_MS;
}

let poll = $state(0);
$effect(() => {
	poll;
	return pollWhileVisible(load);
});

async function send() {
	if (!live || !identity.name || !text.trim() || sending) return;
	sending = true;
	error = '';
	try {
		await api.sendNote(name, { from: identity.name, text, runId: live.id, wrapUp });
		text = '';
		wrapUp = false;
	} catch (err) {
		error = err instanceof Error ? err.message : 'Failed to send';
	} finally {
		sending = false;
		poll++;
	}
}

const time = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

function statusText(note: RunningNote): string {
	if (note.status === 'waiting') return 'waiting';
	if (note.status === 'undelivered') return 'not delivered';
	return `delivered ${note.deliveredAt ? time(note.deliveredAt) : ''}`;
}
</script>

{#if live || notes.length > 0 || error || text.trim()}
	<section class="note-box" aria-label="Send to running agent">
		{#if live || text.trim()}
			<div class="head">
				<span class="heading">Send to running agent</span>
				<span class="sub">
					{live ? `in a ${live.priority} cycle since ${time(live.startedAt)}` : 'the cycle has ended; send a message instead'}
				</span>
			</div>
			<div class="form">
				<textarea
					rows="2"
					maxlength={MAX_CHARS}
					placeholder={identity.name ? `A short note to ${name}…` : 'Choose who you are first'}
					aria-label="Note to {name}"
					disabled={!identity.name}
					bind:value={text}
					onkeydown={(e: KeyboardEvent) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) send(); }}
				></textarea>
				<button class="send-btn" onclick={send} disabled={sending || !live || !identity.name || !text.trim()}>
					{sending ? 'Sending...' : 'Send'}
				</button>
			</div>
		{/if}
		{#if live}
			<label class="wrap-up">
				<input type="checkbox" bind:checked={wrapUp} />
				<span>If it's stuck waiting on sub-agents, ask them to finish early</span>
			</label>
			<div class="hint">
				{name} sees it after the tool call it's on. If that is a long command, the note waits until the command ends.
			</div>
		{/if}
		{#if error}<div class="error" role="alert">{error}</div>{/if}
		{#each notes as note (note.id)}
			<div class="note">
				<span class="status {note.status}" title={note.during ?? ''}>{statusText(note)}</span>
				<span class="note-text">{note.text}</span>
				<span class="sub">{note.from}, {time(note.sentAt)}</span>
			</div>
		{/each}
		{#if notes.some((n) => n.status === 'undelivered')}
			<div class="hint">Not delivered: that cycle ended before {name} could see it. Nothing passes it on.</div>
		{/if}
	</section>
{/if}

<style>
	.note-box {
		background: var(--surface);
		border: 1px solid var(--border);
		border-radius: var(--radius);
		padding: 0.75rem 1rem;
		margin-bottom: 1rem;
	}
	.head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0.25rem 0.75rem; margin-bottom: 0.5rem; }
	.heading { font-weight: 600; font-size: 0.875rem; }
	.sub { font-size: 0.75rem; color: var(--text-muted); white-space: nowrap; }
	.form { display: flex; gap: 0.5rem; align-items: flex-start; }
	textarea {
		flex: 1;
		min-width: 0;
		min-height: 3.5rem;
		padding: 0.5rem 0.75rem;
		border: 1px solid var(--border);
		border-radius: var(--radius);
		font-family: var(--font);
		font-size: 0.875rem;
		background: var(--bg);
		color: var(--text);
		resize: vertical;
	}
	textarea:focus { outline: none; border-color: var(--primary); }
	.send-btn {
		padding: 0.5rem 1rem;
		background: var(--primary);
		color: var(--on-primary);
		border-radius: var(--radius);
		font-weight: 600;
		font-size: 0.875rem;
		transition: background var(--transition);
	}
	.send-btn:hover:not(:disabled) { background: var(--primary-hover); }
	.send-btn:disabled { opacity: 0.5; cursor: default; }
	.wrap-up { display: flex; align-items: center; gap: 0.375rem; font-size: 0.8rem; margin-top: 0.5rem; }
	.hint { font-size: 0.75rem; color: var(--text-muted); margin-top: 0.375rem; }
	.error {
		font-size: 0.8rem;
		color: var(--danger);
		background: var(--danger-subtle);
		border-radius: var(--radius);
		padding: 0.5rem 0.75rem;
		margin-top: 0.5rem;
	}
	.note { display: flex; align-items: baseline; gap: 0.625rem; margin-top: 0.5rem; font-size: 0.8rem; }
	.note-text { flex: 1; min-width: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
	.status {
		flex: none;
		font-size: 0.65rem;
		font-weight: 700;
		text-transform: uppercase;
		padding: 0.04rem 0.4rem;
		border-radius: 99px;
		background: var(--primary-subtle);
		color: var(--primary);
	}
	.status.delivered { background: var(--success-subtle); color: var(--success); }
	.status.undelivered { background: var(--danger-subtle); color: var(--danger); }

	@media (max-width: 640px) {
		textarea { font-size: 1rem; }
		.note { flex-wrap: wrap; justify-content: space-between; gap: 0.25rem 0.625rem; }
		.note-text { order: 1; flex-basis: 100%; }
	}
</style>
