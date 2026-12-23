#!/usr/bin/env node
/**
 * Send a short note to a member that is in the middle of a cycle, or see what became of the last ones.
 * For the person running the host; see teamos/docs/running-notes.md.
 *
 *   node teamos/scripts/note.mjs <Member> [--as <human member>] [--wrap-up] [text]
 *   node teamos/scripts/note.mjs <Member> [--as <human member>] [--wrap-up] - < note.txt
 *   node teamos/scripts/note.mjs <Member>            the current or last cycle's notes
 *
 *   --as <name>   Who the note is from (default: Admin). Must be a human member.
 *   --wrap-up     Also ask sub-agents the member is waiting behind to finish early.
 *
 * Uses TEAMOS_TEAM_DIR, or ./team.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { memberNotes, sendNote } from './lib/notes/store.mjs';

const USAGE = 'Usage: note.mjs <Member> [--as <human member>] [--wrap-up] [text | -]';

async function main() {
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: { as: { type: 'string', default: 'Admin' }, 'wrap-up': { type: 'boolean' }, help: { type: 'boolean' } },
	});
	const [member, ...words] = positionals;
	if (values.help || !member) {
		console.log(USAGE);
		return member || values.help ? 0 : 1;
	}
	const teamDir = process.env.TEAMOS_TEAM_DIR || join(process.cwd(), 'team');

	if (words.length > 0) {
		const text = words.length === 1 && words[0] === '-' ? readFileSync(0, 'utf-8') : words.join(' ');
		const note = await sendNote(teamDir, { member, from: values.as, text, wrapUp: values['wrap-up'], via: 'command line' });
		console.log(`Sent to ${member}'s cycle ${note.runId}. Run this again without text to see when it is delivered.`);
		return 0;
	}

	const { run, notes, missed } = await memberNotes(teamDir, member);
	if (!run) console.log(`${member} is not in a cycle that takes notes, and has no earlier ones.`);
	else console.log(`${run.id}: ${run.live ? 'running' : 'ended'}`);
	for (const n of [...missed, ...notes]) {
		const status = n.status === 'delivered' ? `delivered ${n.deliveredAt} (${n.during})` : n.status === 'waiting' ? 'waiting' : 'NOT delivered';
		console.log(`- ${n.sentAt} ${n.from}: ${status}\n    ${n.text.replaceAll('\n', '\n    ')}`);
	}
	return 0;
}

main().then(
	(code) => process.exit(code),
	(err) => {
		console.error(err.message);
		process.exit(1);
	},
);
