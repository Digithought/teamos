#!/usr/bin/env node
/**
 * The Claude Code hook that hands a running agent its notes (store.mjs). The
 * claude adapter passes it to each cycle with `--settings`; nothing else runs it.
 *
 *   hook.mjs check   after every tool call, and as the agent is about to stop
 *   hook.mjs wait    as the agent stops with sub-agents still running in the background:
 *                    stays until a note arrives and wakes the agent with it
 *
 * A cycle must never fail because of this: every error ends in exit 0 with no
 * output. Exit 2 is `wait` handing over a note, and nothing else.
 */

import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { canWake, stopWaiting, takeNotes, wrapUpFor } from './store.mjs';

const POLL_MS = 500;
/** The runner kills an agent after 10 minutes without output, so give up waiting before that. */
const QUIET_MS = 8 * 60 * 1000;

/** Claude Code keeps the agent going for a run of sub-agents, but not for a shell left running. */
const waitsFor = (input) => (input.background_tasks ?? []).some((t) => t.type === 'subagent');

export function noteText(notes) {
	const parts = notes.map((n) => {
		const by = n.via === 'command line' ? "from the teamos host's command line" : 'through the teamos dashboard';
		return `Message from ${n.from}, sent ${by} at ${n.sentAt} while you work:\n\n${n.text}`;
	});
	const early = notes.some((n) => n.wrapUp) ? ' If a sub-agent has just returned early, it was asked to, so that you could read this.' : '';
	return `${parts.join('\n\n---\n\n')}\n\n(A person on your team wrote this to you during this cycle. Take it into account now, then carry on.${early})`;
}

function wrapUpText(note) {
	return (
		`From the teamos runner: ${note.from}, a person on this team, has a message for the agent that started you, ` +
		`and that agent can't read it until you return. So ${note.from} asks you to finish early: complete the step you are on, leave things in a ` +
		`working state, then return what you have and say what is left undone.`
	);
}

function check(dir, input) {
	const event = input.hook_event_name;
	if (!['PostToolUse', 'PostToolUseFailure', 'Stop'].includes(event)) return null;
	const context = (text) => ({ hookSpecificOutput: { hookEventName: event, additionalContext: text } });
	// A sub-agent's tool calls fire this too. The note is not for it, so it stays pending.
	if (input.agent_id) {
		const note = event === 'Stop' ? null : wrapUpFor(dir, input.agent_id);
		return note && context(wrapUpText(note));
	}
	if (event === 'Stop') {
		if (waitsFor(input) || !canWake(dir)) return null;
		const notes = takeNotes(dir, 'as it was finishing', { wakes: true });
		return notes.length ? { decision: 'block', reason: noteText(notes) } : null;
	}
	const notes = takeNotes(dir, `after ${input.tool_name ?? 'a tool call'}`);
	return notes.length ? context(noteText(notes)) : null;
}

async function wait(dir, input) {
	if (input.agent_id || !waitsFor(input) || !canWake(dir)) return null;
	const token = randomBytes(8).toString('hex');
	writeFileSync(join(dir, 'waiter'), token);
	const taskIds = input.background_tasks.map((t) => t.id);
	// While this runs, Claude Code holds back the news that a task has finished, so look for that first.
	while (!stopWaiting(dir, { token, taskIds, idleMs: QUIET_MS })) {
		const notes = takeNotes(dir, 'while it waited for sub-agents', { wakes: true });
		if (notes.length) return noteText(notes);
		await new Promise((r) => setTimeout(r, POLL_MS));
	}
	return null;
}

if (process.argv[1] && import.meta.filename === process.argv[1]) {
	let code = 0;
	try {
		const dir = process.env.TEAMOS_NOTES_DIR;
		const input = JSON.parse(readFileSync(0, 'utf-8'));
		if (dir && process.argv[2] === 'check') {
			const out = check(dir, input);
			if (out) writeSync(1, JSON.stringify(out));
		} else if (dir && process.argv[2] === 'wait') {
			const text = await wait(dir, input);
			if (text) {
				writeSync(2, text);
				code = 2;
			}
		}
	} catch {
		code = 0;
	}
	process.exit(code);
}
