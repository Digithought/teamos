<script lang="ts">
import { ApiError, api } from '../lib/api.js';
import type { DashboardView } from '../lib/dashboards.js';
import { identity } from '../lib/identity.svelte.js';
import { router } from '../lib/router.svelte.js';
import { myTasks } from '../lib/tasks.svelte.js';
import { EFFORT_LEVELS, type Effort, type MailboxCounts, type MemberDetail, type MemberSummary } from '../lib/types.js';
import DashboardTab from './dashboard/DashboardTab.svelte';
import FyiDigest from './FyiDigest.svelte';
import Mailbox from './Mailbox.svelte';
import MemberChat from './MemberChat.svelte';
import MemberLogs from './MemberLogs.svelte';
import RunningNote from './RunningNote.svelte';
import TodoList from './TodoList.svelte';

const { name }: { name: string } = $props();

let detail = $state<MemberDetail | null>(null);
let loading = $state(true);
const TABS = ['dashboard', 'messages', 'chat', 'todos', 'state', 'schedule', 'logs'] as const;
type Tab = (typeof TABS)[number];
let tab = $state<Tab>('messages');
/** The roster, for who is human and who can be chatted with. */
let members = $state<MemberSummary[]>([]);
/** Reported up by <Mailbox> so the tab badge doesn't need a second fetch of the same mailboxes. */
let mailCounts = $state<MailboxCounts | null>(null);

/** Null when the member has none; otherwise it's the first tab, and the one a visit opens on. */
let dashboard = $state.raw<{ view: DashboardView | null } | null>(null);
/** Whose tab has been chosen, by a link or by opening on the dashboard, so a reload keeps it. */
let openedFor = '';

const isMe = $derived(identity.name === name);

async function findDashboard(member: string) {
	try {
		const view = await api.dashboard(member);
		return view.exists ? { view } : null;
	} catch (err) {
		// No such thing here, against a failure the tab should show.
		return err instanceof ApiError && (err.status === 404 || err.status === 400) ? null : { view: null };
	}
}

async function load() {
	loading = true;
	const asked = name;
	const [member, found] = await Promise.all([api.member(asked), findDashboard(asked)]);
	if (asked !== name) return;
	detail = member;
	dashboard = found;
	loading = false;
	if (openedFor !== asked) {
		openedFor = asked;
		if (found) tab = 'dashboard';
	}
	if (!found && tab === 'dashboard') tab = 'messages';
}

$effect(() => {
	name;
	load();
	api
		.members()
		.then((m) => (members = m))
		.catch(() => {
			/* without the roster the tabs still work; the chat buttons stay hidden */
		});
});

// Links into this page say what to open: `?msg=` a message, `?tab=` a tab. A tab
// is dropped from the URL once opened, so the same link works a second time.
$effect(() => {
	const { msg, tab: wanted } = router.query;
	if (msg) {
		tab = 'messages';
		openedFor = name;
	} else if (wanted) {
		if (TABS.includes(wanted as Tab)) {
			tab = wanted as Tab;
			openedFor = name;
		}
		router.replace(router.path);
	}
});

async function reloadTodos() {
	const member = name;
	const { items } = await api.todos(member);
	if (detail && member === name) detail.todos = { items };
	void myTasks.refresh();
}

let newEventTitle = $state('');
let newEventTime = $state('');
let newEventEffort = $state<Effort | ''>('');
let newEventOnTime = $state(false);
let newEventMainLoop = $state(false);

async function addEvent() {
	if (!newEventTime || !detail) return;
	const title = newEventTitle.trim() || '(untitled)';
	await api.addEvent(name, {
		title,
		time: new Date(newEventTime).toISOString(),
		effort: newEventEffort || undefined,
		onTime: newEventOnTime || undefined,
		mainLoop: newEventMainLoop || undefined,
	});
	newEventEffort = '';
	newEventOnTime = false;
	newEventMainLoop = false;
	const fresh = await api.schedule(name);
	detail.schedule.events = fresh.events as typeof detail.schedule.events;
	newEventTitle = '';
	newEventTime = '';
}

async function removeEvent(id: string) {
	if (!detail || !id) return;
	await api.removeEvent(name, id);
	detail.schedule.events = detail.schedule.events.filter((e) => (e as { id?: string }).id !== id);
}

let editingState = $state(false);
let stateText = $state('');
let savingState = $state(false);

function startEditState() {
	stateText = detail?.state ?? '';
	editingState = true;
}

async function saveState() {
	if (!detail) return;
	savingState = true;
	await api.updateState(name, stateText);
	detail.state = stateText;
	editingState = false;
	savingState = false;
}

function cancelEditState() {
	editingState = false;
}

const profileMeta = $derived(detail?.profile.meta ?? {});

let editingProfile = $state(false);
let savingProfile = $state(false);
let profileError = $state('');
let editTitle = $state('');
let editType = $state<'ai' | 'human'>('ai');
let editActive = $state(true);
let editRoles = $state('');
let editDescription = $state('');
let editBody = $state('');

function startEditProfile() {
	if (!detail) return;
	const meta = detail.profile.meta as Record<string, unknown>;
	editTitle = (meta.title as string) ?? '';
	editType = (meta.type as 'ai' | 'human') ?? 'ai';
	editActive = meta.active !== false;
	const roles = Array.isArray(meta.roles) ? (meta.roles as string[]) : [];
	editRoles = roles.join(', ');
	editDescription = (meta.description as string) ?? '';
	editBody = detail.profile.body ?? '';
	profileError = '';
	editingProfile = true;
}

async function saveProfile() {
	if (!detail) return;
	savingProfile = true;
	profileError = '';
	try {
		const roles = editRoles
			.split(',')
			.map((r) => r.trim())
			.filter(Boolean);
		await api.updateMemberProfile(name, {
			title: editTitle.trim(),
			type: editType,
			active: editActive,
			roles,
			description: editDescription.trim(),
			body: editBody,
		});
		editingProfile = false;
		await load();
	} catch (err) {
		profileError = err instanceof Error ? err.message : 'Failed to save';
	} finally {
		savingProfile = false;
	}
}

async function deleteMember() {
	if (!detail) return;
	const confirmed = window.confirm(
		`Delete member "${name}"? This will remove their profile, mailbox, todos, and schedule. This cannot be undone.`,
	);
	if (!confirmed) return;
	try {
		await api.deleteMember(name);
		router.navigate('/');
	} catch (err) {
		profileError = err instanceof Error ? err.message : 'Failed to delete';
	}
}
</script>

{#if loading}
	<div class="loading">Loading...</div>
{:else if detail}
	<div class="header">
		<button class="back" onclick={() => router.navigate('/')}>← Back</button>
		<div class="header-info">
			<h1 class="name">
				{detail.name}
				{#if isMe}<span class="you-tag">you</span>{/if}
			</h1>
			<span class="title">{profileMeta.title ?? ''}</span>
			<span class="type-badge" class:human={profileMeta.type === 'human'} class:ai={profileMeta.type === 'ai'}>
				{profileMeta.type ?? 'unknown'}
			</span>
		</div>
		<div class="header-actions">
			<a class="compose-btn" href="#/compose">Send Message</a>
			{#if !editingProfile}
				<button class="edit-btn" onclick={startEditProfile}>Edit</button>
			{/if}
			<button class="delete-btn" onclick={deleteMember}>Delete</button>
		</div>
	</div>

	{#if editingProfile}
		<div class="profile-form">
			<div class="form-row">
				<div class="form-group" style="flex:2">
					<label class="label" for="edit-title">Title</label>
					<input id="edit-title" type="text" bind:value={editTitle} />
				</div>
				<div class="form-group" style="flex:1">
					<label class="label" for="edit-type">Type</label>
					<select id="edit-type" bind:value={editType}>
						<option value="ai">ai</option>
						<option value="human">human</option>
					</select>
				</div>
				<div class="form-group" style="flex:0 0 auto">
					<label class="label" for="edit-active">Active</label>
					<label class="checkbox-label">
						<input id="edit-active" type="checkbox" bind:checked={editActive} />
						<span>active</span>
					</label>
				</div>
			</div>
			<div class="form-group">
				<label class="label" for="edit-roles">Roles (comma separated)</label>
				<input id="edit-roles" type="text" bind:value={editRoles} />
			</div>
			<div class="form-group">
				<label class="label" for="edit-description">Description</label>
				<textarea id="edit-description" rows="2" bind:value={editDescription}></textarea>
			</div>
			<div class="form-group">
				<label class="label" for="edit-body">Profile body (markdown)</label>
				<textarea id="edit-body" rows="6" bind:value={editBody}></textarea>
			</div>
			{#if profileError}
				<div class="form-error">{profileError}</div>
			{/if}
			<div class="form-actions">
				<button class="add-btn" onclick={saveProfile} disabled={savingProfile}>
					{savingProfile ? 'Saving...' : 'Save'}
				</button>
				<button class="cancel-btn" onclick={() => editingProfile = false}>Cancel</button>
			</div>
		</div>
	{/if}

	{#if profileMeta.roles}
		<div class="roles">
			{#each (Array.isArray(profileMeta.roles) ? profileMeta.roles : []) as role}
				<span class="role-tag">{role}</span>
			{/each}
		</div>
	{/if}

	{#if profileMeta.type === 'ai'}
		{#key name}<RunningNote {name} />{/key}
	{/if}

	<div class="tabs">
		{#if dashboard}
			<button class="tab" class:active={tab === 'dashboard'} onclick={() => tab = 'dashboard'}>Dashboard</button>
		{/if}
		<button class="tab" class:active={tab === 'messages'} onclick={() => tab = 'messages'}>
			Messages {#if mailCounts && mailCounts.inboxMessages > 0}<span class="badge">{mailCounts.inboxMessages}</span>{/if}
		</button>
		<button class="tab" class:active={tab === 'chat'} onclick={() => tab = 'chat'}>Chat</button>
		<button class="tab" class:active={tab === 'todos'} onclick={() => tab = 'todos'}>
			Todos {#if detail.todos.items.length > 0}<span class="badge">{detail.todos.items.length}</span>{/if}
		</button>
		<button class="tab" class:active={tab === 'state'} onclick={() => tab = 'state'}>State</button>
		<button class="tab" class:active={tab === 'schedule'} onclick={() => tab = 'schedule'}>
			Schedule {#if detail.schedule.events.length > 0}<span class="badge">{detail.schedule.events.length}</span>{/if}
		</button>
		<button class="tab" class:active={tab === 'logs'} onclick={() => tab = 'logs'}>Logs</button>
	</div>

	<div class="tab-content" class:bare={tab === 'dashboard'}>
		{#if tab === 'dashboard' && dashboard}
			{#key name}<DashboardTab {name} initial={dashboard.view} />{/key}
		{:else if tab === 'messages'}
			{#if profileMeta.type === 'human'}<FyiDigest {name} />{/if}
			<Mailbox {name} {members} oncounts={(c) => (mailCounts = c)} />

		{:else if tab === 'chat'}
			<MemberChat {name} />

		{:else if tab === 'logs'}
			<MemberLogs {name} />

		{:else if tab === 'todos'}
			{#if detail.todos.error}<div class="error" role="alert">{detail.todos.error}</div>{/if}
			<TodoList owner={name} items={detail.todos.items} {members} onchanged={reloadTodos} />

		{:else if tab === 'state'}
			<div class="state-content">
				{#if editingState}
					<textarea class="state-editor" bind:value={stateText}></textarea>
					<div class="state-actions">
						<button class="add-btn" onclick={saveState} disabled={savingState}>
							{savingState ? 'Saving...' : 'Save'}
						</button>
						<button class="cancel-btn" onclick={cancelEditState}>Cancel</button>
					</div>
				{:else}
					<pre class="state-text">{detail.state || 'No state information'}</pre>
					<button class="edit-state-btn" onclick={startEditState}>Edit</button>
				{/if}
			</div>

		{:else if tab === 'schedule'}
			<div class="add-form">
				<input class="add-input" type="datetime-local" bind:value={newEventTime} />
				<input class="add-input" type="text" placeholder="Event title..." bind:value={newEventTitle} onkeydown={(e: KeyboardEvent) => { if (e.key === 'Enter') addEvent(); }} />
				<select class="add-select" bind:value={newEventEffort} title="Effort for the cycle that handles this event">
					<option value="">effort: member's</option>
					{#each EFFORT_LEVELS as level}
						<option value={level}>effort: {level}</option>
					{/each}
				</select>
				<label class="add-check" title="Once due, run this member next instead of when their turn comes"><input type="checkbox" bind:checked={newEventOnTime} /> on time</label>
				<label class="add-check" title="Needs a browser, a test suite, a build or a dev server: the lanes leave it to the main loop"><input type="checkbox" bind:checked={newEventMainLoop} /> main loop only</label>
				<button class="add-btn" onclick={addEvent}>Add</button>
			</div>
			{#if detail.schedule.events.length === 0}
				<div class="empty">No scheduled events</div>
			{:else}
				{#each detail.schedule.events as event (event.id)}
					<div class="event">
						<span class="event-time">{new Date(event.time).toLocaleString()}</span>
						{#if event.title}
							<span class="event-title">{event.title}</span>
						{/if}
						{#if event.onTime}
							<span class="project-badge" title="Runs this member next once it is due">on time</span>
						{/if}
						{#if event.mainLoop}
							<span class="project-badge" title="The lanes leave this to the main loop">main loop</span>
						{/if}
						{#if event.effort}
							<span class="project-badge" title="Effort for the cycle that handles this">effort: {event.effort}</span>
						{/if}
						<button class="event-remove" onclick={() => removeEvent(event.id)} title="Remove">×</button>
					</div>
				{/each}
			{/if}
		{/if}
	</div>
{/if}

<style>
	.error {
		font-size: 0.8rem;
		color: var(--danger);
		background: var(--danger-subtle);
		border-radius: var(--radius);
		padding: 0.5rem 0.75rem;
		margin-bottom: 0.75rem;
	}
	.loading { text-align: center; padding: 3rem; color: var(--text-muted); }
	.header {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 0.5rem 1rem;
		margin-bottom: 0.75rem;
	}
	.back {
		color: var(--text-muted);
		font-size: 0.875rem;
		padding: 0.375rem 0.75rem;
		border-radius: var(--radius);
		transition: all var(--transition);
	}
	.back:hover { background: var(--surface); color: var(--text); }
	.header-info {
		display: flex;
		align-items: baseline;
		gap: 0.75rem;
		flex: 1;
	}
	.name {
		font-size: 1.5rem;
		font-weight: 700;
		display: flex;
		align-items: center;
		gap: 0.5rem;
	}
	.you-tag {
		font-size: 0.6rem;
		font-weight: 700;
		text-transform: uppercase;
		padding: 0.06rem 0.375rem;
		border-radius: 99px;
		background: var(--human-subtle);
		color: var(--human);
	}
	.title { color: var(--text-muted); font-size: 0.9rem; }
	.type-badge {
		font-size: 0.65rem;
		font-weight: 700;
		text-transform: uppercase;
		letter-spacing: 0.05em;
		padding: 0.125rem 0.5rem;
		border-radius: 99px;
	}
	.type-badge.human { background: var(--human-subtle); color: var(--human); }
	.type-badge.ai { background: var(--ai-subtle); color: var(--ai); }
	.compose-btn {
		padding: 0.5rem 1rem;
		background: var(--primary);
		color: var(--on-primary);
		border-radius: var(--radius);
		font-weight: 600;
		font-size: 0.875rem;
		transition: background var(--transition);
		text-decoration: none;
	}
	.compose-btn:hover { background: var(--primary-hover); text-decoration: none; }
	.header-actions { display: flex; gap: 0.5rem; align-items: center; }
	.edit-btn {
		padding: 0.5rem 0.75rem;
		border: 1px solid var(--border);
		border-radius: var(--radius);
		font-weight: 600;
		font-size: 0.8rem;
		color: var(--text-muted);
		background: var(--surface);
		transition: all var(--transition);
	}
	.edit-btn:hover { background: var(--bg); color: var(--text); }
	.delete-btn {
		padding: 0.5rem 0.75rem;
		border: 1px solid var(--danger);
		border-radius: var(--radius);
		font-weight: 600;
		font-size: 0.8rem;
		color: var(--danger);
		background: transparent;
		transition: all var(--transition);
	}
	.delete-btn:hover { background: var(--danger); color: var(--on-primary); }
	.profile-form {
		background: var(--surface);
		border: 1px solid var(--border);
		border-radius: var(--radius);
		padding: 1rem;
		margin-bottom: 1rem;
	}
	.profile-form .form-row { display: flex; gap: 1rem; align-items: flex-end; }
	.profile-form .form-group { margin-bottom: 0.75rem; }
	.profile-form .label {
		display: block;
		font-size: 0.75rem;
		font-weight: 600;
		color: var(--text-muted);
		margin-bottom: 0.25rem;
	}
	.profile-form input[type="text"],
	.profile-form select,
	.profile-form textarea {
		width: 100%;
		padding: 0.5rem 0.75rem;
		border: 1px solid var(--border);
		border-radius: var(--radius);
		font-family: var(--font);
		font-size: 0.875rem;
		background: var(--bg);
		color: var(--text);
	}
	.profile-form input:focus, .profile-form select:focus, .profile-form textarea:focus {
		outline: none;
		border-color: var(--primary);
	}
	.checkbox-label {
		display: flex;
		align-items: center;
		gap: 0.375rem;
		font-size: 0.875rem;
		color: var(--text);
		padding: 0.5rem 0;
	}
	.form-error {
		font-size: 0.8rem;
		color: var(--danger);
		padding: 0.5rem 0.75rem;
		background: var(--danger-subtle);
		border-radius: var(--radius);
		margin-bottom: 0.5rem;
	}
	.form-actions { display: flex; gap: 0.5rem; }
	.roles { display: flex; gap: 0.375rem; margin-bottom: 1rem; }
	.role-tag {
		font-size: 0.7rem;
		font-weight: 500;
		padding: 0.125rem 0.5rem;
		border-radius: 99px;
		background: var(--bg);
		color: var(--text-muted);
		border: 1px solid var(--border);
	}

	.tabs {
		display: flex;
		gap: 0.25rem;
		border-bottom: 1px solid var(--border);
		margin-bottom: 1rem;
		overflow-x: auto;
		scrollbar-width: none;
	}
	.tab {
		flex: none;
		padding: 0.625rem 1rem;
		font-weight: 500;
		font-size: 0.875rem;
		color: var(--text-muted);
		border-bottom: 2px solid transparent;
		transition: all var(--transition);
		display: flex;
		align-items: center;
		gap: 0.375rem;
	}
	.tab:hover { color: var(--text); }
	.tab.active { color: var(--primary); border-bottom-color: var(--primary); }
	.badge {
		font-size: 0.7rem;
		font-weight: 700;
		padding: 0.06rem 0.4rem;
		border-radius: 99px;
		background: var(--primary-subtle);
		color: var(--primary);
	}

	.tab-content {
		background: var(--surface);
		border: 1px solid var(--border);
		border-radius: var(--radius);
		padding: 1rem;
	}
	/* Panels are their own boxes. */
	.tab-content.bare { background: none; border: none; padding: 0; }
	.empty { text-align: center; padding: 2rem; color: var(--text-muted); font-style: italic; }

	.project-badge {
		font-size: 0.65rem;
		font-weight: 600;
		padding: 0.06rem 0.4rem;
		border-radius: 99px;
		background: var(--primary-subtle);
		color: var(--primary);
	}
	.state-content {
		max-height: 600px;
		overflow-y: auto;
	}
	.state-text {
		font-family: var(--font);
		font-size: 0.875rem;
		line-height: 1.7;
		white-space: pre-wrap;
		word-wrap: break-word;
	}
	.state-editor {
		width: 100%;
		min-height: 300px;
		padding: 0.75rem;
		border: 1px solid var(--border);
		border-radius: var(--radius);
		font-family: var(--font);
		font-size: 0.875rem;
		line-height: 1.7;
		background: var(--bg);
		color: var(--text);
		resize: vertical;
	}
	.state-editor:focus { outline: none; border-color: var(--primary); }
	.state-actions {
		display: flex;
		gap: 0.5rem;
		margin-top: 0.75rem;
	}
	.cancel-btn {
		padding: 0.5rem 1rem;
		border: 1px solid var(--border);
		border-radius: var(--radius);
		font-weight: 600;
		font-size: 0.875rem;
		color: var(--text-muted);
		transition: all var(--transition);
	}
	.cancel-btn:hover { background: var(--bg); color: var(--text); }
	.edit-state-btn {
		margin-top: 0.75rem;
		padding: 0.375rem 0.75rem;
		border: 1px solid var(--border);
		border-radius: var(--radius);
		font-weight: 600;
		font-size: 0.8rem;
		color: var(--text-muted);
		transition: all var(--transition);
	}
	.edit-state-btn:hover { background: var(--bg); color: var(--text); }

	.event {
		padding: 0.5rem 0.75rem;
		border: 1px solid var(--border);
		border-radius: var(--radius);
		margin-bottom: 0.375rem;
		display: flex;
		gap: 1rem;
		align-items: center;
	}
	.event-time { font-weight: 600; font-size: 0.875rem; }
	.event-title { color: var(--text-muted); font-size: 0.875rem; flex: 1; }
	.event-remove {
		margin-left: auto;
		color: var(--text-light);
		font-size: 1.1rem;
		line-height: 1;
		padding: 0.125rem 0.375rem;
		border-radius: var(--radius);
		transition: all var(--transition);
	}
	.event-remove:hover { color: var(--danger); background: var(--danger-subtle); }

	.add-form {
		display: flex;
		gap: 0.5rem;
		margin-bottom: 1rem;
		align-items: center;
	}
	.add-input {
		flex: 1;
		padding: 0.5rem 0.75rem;
		border: 1px solid var(--border);
		border-radius: var(--radius);
		font-size: 0.875rem;
		background: var(--bg);
		color: var(--text);
	}
	.add-input:focus { outline: none; border-color: var(--primary); }
	.add-check { display: flex; align-items: center; gap: 0.25rem; font-size: 0.875rem; color: var(--text-muted); }
	.add-select {
		padding: 0.5rem 0.75rem;
		border: 1px solid var(--border);
		border-radius: var(--radius);
		font-size: 0.875rem;
		background: var(--bg);
		color: var(--text);
	}
	.add-btn {
		padding: 0.5rem 1rem;
		background: var(--primary);
		color: var(--on-primary);
		border-radius: var(--radius);
		font-weight: 600;
		font-size: 0.875rem;
		transition: background var(--transition);
	}
	.add-btn:hover { background: var(--primary-hover); }

	@media (max-width: 640px) {
		.header { flex-wrap: wrap; gap: 0.5rem; }
		.header-info { flex-wrap: wrap; gap: 0.25rem 0.5rem; }
		.header-actions { width: 100%; }
		.roles { flex-wrap: wrap; }
		.tabs { overflow-x: auto; scrollbar-width: none; }
		.tab { flex-shrink: 0; padding: 0.625rem 0.75rem; }
		.tab-content { padding: 0.75rem; }
		.add-form { flex-wrap: wrap; }
		.add-input { flex-basis: 100%; min-width: 0; font-size: 1rem; }
		.profile-form .form-row { flex-wrap: wrap; }
		.event { flex-wrap: wrap; gap: 0.25rem 0.75rem; }
	}
</style>
