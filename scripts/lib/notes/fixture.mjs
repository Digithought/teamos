/** A throwaway team with one member mid-cycle, for the tests of notes. */

import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openRun } from './store.mjs';

export async function makeNotesTeam(t) {
	const root = await mkdtemp(join(tmpdir(), "teamos-notes it's-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const teamDir = join(root, 'team');
	await mkdir(join(teamDir, '.logs'), { recursive: true });
	const member = (name, type) => ({ name, type, title: name, roles: [], active: true });
	const members = [member('Nate', 'human'), member('Admin', 'human'), member('Ada', 'ai'), member('Bob', 'ai')];
	await writeFile(join(teamDir, 'members.json'), JSON.stringify({ members }));
	let n = 0;
	return {
		root,
		teamDir,
		/** Start a cycle for `name`, as cycle.mjs does. */
		async start(name = 'Ada') {
			const logFile = join(teamDir, '.logs', `${name}.today.2026-01-01T00-00-00-${String(n++).padStart(3, '0')}Z.log`);
			await writeFile(logFile, 'Started\n');
			return openRun(teamDir, { member: name, priority: 'today', logFile });
		},
		log: (run) => readFile(run.logFile, 'utf-8'),
	};
}
