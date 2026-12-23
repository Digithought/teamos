import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { noteHookSettings } from '../agents/claude.mjs';
import { makeNotesTeam } from './fixture.mjs';
import { MAX_WAKES, closeRun, memberNotes, sendNote, takeNotes, taskEnded } from './store.mjs';

const { hooks } = JSON.parse(noteHookSettings());
const CHECK = hooks.PostToolUse[0].hooks[0].command;
const WAIT = hooks.Stop[0].hooks[1].command;

/** Run a hook command as Claude Code does: through sh, the event on stdin. */
function hook(command, run, input, env = {}) {
	const child = spawn('sh', ['-c', command], { env: { ...process.env, TEAMOS_NOTES_DIR: run?.dir ?? '', ...env } });
	let stdout = '';
	let stderr = '';
	child.stdout.on('data', (d) => (stdout += d));
	child.stderr.on('data', (d) => (stderr += d));
	child.stdin.on('error', () => {}); // it may exit without reading
	child.stdin.end(typeof input === 'string' ? input : JSON.stringify(input));
	return new Promise((resolve) => child.on('close', (code) => resolve({ code, stdout, stderr })));
}
const TOOL = { hook_event_name: 'PostToolUse', tool_name: 'Bash' };
const STOP = { hook_event_name: 'Stop', stop_hook_active: false, background_tasks: [] };
const AGENT = { id: 'a1', type: 'subagent', status: 'running' };
const QUIET = { code: 0, stdout: '', stderr: '' };
const send = (team, extra) => sendNote(team.teamDir, { member: 'Ada', from: 'Nate', text: 'Wrap up please', ...extra });

test('settings: every tool call, failed ones too, the stop, and a notice to sub-agents', async () => {
	assert.deepEqual(Object.keys(hooks), ['PostToolUse', 'PostToolUseFailure', 'Stop', 'SubagentStart']);
	assert.equal(hooks.Stop[0].hooks[1].asyncRewake, true);
	const { stdout } = await hook(hooks.SubagentStart[0].hooks[0].command, null, {});
	const notice = JSON.parse(stdout).hookSpecificOutput;
	assert.equal(notice.hookEventName, 'SubagentStart');
	assert.match(notice.additionalContext, /starts "From the teamos runner:"/);
});

test('after a tool call the agent gets the note once, with who it is from', async (t) => {
	const team = await makeNotesTeam(t);
	const run = await team.start();
	assert.deepEqual(await hook(CHECK, run, TOOL), QUIET);
	await send(team, { wrapUp: true });
	await send(team, { from: 'Admin', via: 'command line', text: 'Second' });
	for (const event of ['PostToolUseFailure', 'PostToolUse']) {
		const { code, stdout } = await hook(CHECK, run, { ...TOOL, hook_event_name: event });
		assert.equal(code, 0);
		if (event === 'PostToolUse') {
			assert.equal(stdout, '');
			continue;
		}
		const { hookSpecificOutput: out } = JSON.parse(stdout);
		assert.equal(out.hookEventName, event);
		assert.match(out.additionalContext, /Message from Nate, sent through the teamos dashboard at .*\n\nWrap up please/);
		assert.match(out.additionalContext, /If a sub-agent has just returned early, it was asked to/);
		assert.match(out.additionalContext, /Message from Admin, sent from the teamos host's command line/);
	}
});

test('parallel tool calls hand the note over once', async (t) => {
	const team = await makeNotesTeam(t);
	const run = await team.start();
	await send(team);
	const results = await Promise.all(Array.from({ length: 6 }, () => hook(CHECK, run, TOOL)));
	assert.equal(results.filter((r) => r.stdout).length, 1);
	assert.ok(results.every((r) => r.code === 0));
});

test("a sub-agent's tool call leaves the note for the main agent", async (t) => {
	const team = await makeNotesTeam(t);
	const run = await team.start();
	await send(team, { wrapUp: true });
	// Fresh notes are left alone: an agent waiting on background work gets them itself.
	assert.deepEqual(await hook(CHECK, run, { ...TOOL, agent_id: 'a1' }), QUIET);
	assert.equal((await memberNotes(team.teamDir, 'Ada')).notes[0].status, 'waiting');
});

test('a note marked wrapUp asks each sub-agent once to finish, and stays for the main agent', async (t) => {
	const team = await makeNotesTeam(t);
	const run = await team.start();
	const age = async (note) => {
		const id = `old-${note.wrapUp ? 'wrap' : 'plain'}`;
		await writeFile(join(run.dir, 'pending', `${id}.json`), JSON.stringify({ ...note, id, sentAt: new Date(Date.now() - 60_000).toISOString() }));
	};
	await age({ from: 'Nate', text: 'secret plan' });
	assert.deepEqual(await hook(CHECK, run, { ...TOOL, agent_id: 'a1' }), QUIET);
	await age({ from: 'Nate', text: 'Stop now', wrapUp: true });
	for (const agent_id of ['a1', 'b2']) {
		const { stdout } = await hook(CHECK, run, { ...TOOL, agent_id });
		const text = JSON.parse(stdout).hookSpecificOutput.additionalContext;
		assert.match(text, /^From the teamos runner: Nate, a person on this team, has a message for the agent that started you/);
		assert.doesNotMatch(text, /Stop now|secret/);
		assert.deepEqual(await hook(CHECK, run, { ...TOOL, agent_id }), QUIET);
	}
	assert.deepEqual(await hook(CHECK, run, { ...TOOL, agent_id: '../../x' }), QUIET);
	assert.equal(takeNotes(run.dir, 'x').length, 2);
});

test('a note that comes as the agent finishes keeps it going, once', async (t) => {
	const team = await makeNotesTeam(t);
	const run = await team.start();
	await send(team);
	const { stdout } = await hook(CHECK, run, STOP);
	assert.equal(JSON.parse(stdout).decision, 'block');
	assert.match(JSON.parse(stdout).reason, /Wrap up please/);
	assert.deepEqual(await hook(CHECK, run, { ...STOP, stop_hook_active: true }), QUIET);

	for (let i = 1; i < MAX_WAKES; i++) {
		await send(team);
		assert.match((await hook(CHECK, run, STOP)).stdout, /block/);
	}
	// Claude Code would drop it past its limit, so it waits for a tool call or is reported as missed.
	await send(team);
	assert.deepEqual(await hook(CHECK, run, STOP), QUIET);
	assert.deepEqual(await hook(WAIT, run, { ...STOP, background_tasks: [AGENT] }), QUIET);
	assert.match((await hook(CHECK, run, TOOL)).stdout, /Wrap up/);
});

test('while sub-agents run, the waiting hook wakes the agent with the note', async (t) => {
	const team = await makeNotesTeam(t);
	const run = await team.start();
	const stop = { ...STOP, background_tasks: [AGENT] };
	const waiting = hook(WAIT, run, stop);
	await sleep(700);
	await send(team);
	// Only one of a Stop's two hooks may take it.
	assert.deepEqual(await hook(CHECK, run, stop), QUIET);
	const { code, stdout, stderr } = await waiting;
	assert.doesNotMatch(stderr, /returned early/);
	assert.equal(code, 2);
	assert.equal(stdout, '');
	assert.match(stderr, /^Message from Nate/);
	assert.equal((await memberNotes(team.teamDir, 'Ada')).notes[0].during, 'while it waited for sub-agents');
});

test('the waiting hook lets go when it is no longer wanted', async (t) => {
	const team = await makeNotesTeam(t);
	const run = await team.start();
	const wait = (tasks) => hook(WAIT, run, { ...STOP, background_tasks: tasks });

	// Claude Code does not wait for a shell left running, such as a server, so neither does this.
	assert.deepEqual(await wait([{ id: 's1', type: 'shell' }]), QUIET);
	assert.deepEqual(await wait([]), QUIET);

	taskEnded(run, 'a1');
	assert.deepEqual(await wait([AGENT, { id: 'a2', type: 'subagent' }]), QUIET);

	const older = wait([{ id: 'a3', type: 'subagent' }]);
	await sleep(700);
	const newer = wait([{ id: 'a3', type: 'subagent' }]);
	assert.deepEqual(await older, QUIET);
	await closeRun(run);
	assert.deepEqual(await newer, QUIET);
});

test('an error of any kind is silent and exits 0', async (t) => {
	const team = await makeNotesTeam(t);
	const run = await team.start();
	await send(team);
	for (const command of [CHECK, WAIT]) {
		for (const input of ['', 'not json', 'null', '[]', '"x"']) {
			assert.deepEqual(await hook(command, run, input), QUIET, `${command} ${input}`);
		}
		assert.deepEqual(await hook(command, { dir: '/nowhere' }, TOOL), QUIET);
		assert.deepEqual(await hook(command, null, TOOL), QUIET);
	}
	// A large tool result it never reads.
	assert.deepEqual(await hook(CHECK, { dir: '/nowhere' }, { ...TOOL, tool_response: 'x'.repeat(5_000_000) }), QUIET);
	await writeFile(join(run.dir, 'pending', 'bad.json'), '{"text":');
	assert.equal((await hook(CHECK, run, TOOL)).code, 0);
	if (process.getuid() !== 0) {
		await send(team);
		await chmod(join(run.dir, 'taken'), 0o500);
		assert.deepEqual(await hook(CHECK, run, TOOL), QUIET);
		await chmod(join(run.dir, 'taken'), 0o700);
	}
	assert.equal((await readdir(run.dir)).includes('run.json'), true);
	await rm(run.dir, { recursive: true });
	assert.deepEqual(await hook(CHECK, run, TOOL), QUIET);
});
