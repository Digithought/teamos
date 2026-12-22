/** A throwaway team/ for the dashboard tests. */

import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export async function makeTeam(t, members = ['Ada']) {
	const repoRoot = await realpath(await mkdtemp(join(tmpdir(), 'teamos-dash-')));
	t.after(() => rm(repoRoot, { recursive: true, force: true }));
	const teamDir = join(repoRoot, 'team');
	for (const m of members) await mkdir(join(teamDir, 'members', m), { recursive: true });
	const write = async (path, content) => {
		const file = join(teamDir, path);
		await mkdir(dirname(file), { recursive: true });
		await writeFile(file, typeof content === 'string' ? content : JSON.stringify(content));
		return file;
	};
	return {
		repoRoot,
		teamDir,
		write,
		/** Write inside Ada's dashboard folder. */
		dash: (path, content) => write(`members/Ada/dashboard/${path}`, content),
	};
}
