/**
 * The dashboard as it really runs, for tests: this folder's Vite config, API
 * plugin and guard, over a throwaway team, on a free loopback port.
 */

import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createServer } from 'vite';
import { makeTeam } from '../../../scripts/lib/dashboards/fixture.mjs';

const uiDir = resolve(import.meta.dirname, '../..');

export async function serveTeam(t) {
	const team = await makeTeam(t, ['Nate', 'Ada']);
	const member = (name, type) => ({ name, type, title: name, roles: [], active: true });
	await team.write('members.json', { members: [member('Nate', 'human'), member('Ada', 'ai')] });

	// The config reads this as it loads.
	process.env.TEAMOS_PROJECT_ROOT = team.repoRoot;
	const server = await createServer({
		root: uiDir,
		configFile: join(uiDir, 'vite.config.ts'),
		cacheDir: join(team.repoRoot, '.vite'),
		logLevel: 'error',
		server: { host: '127.0.0.1', port: 0 },
	});
	await server.listen();
	t.after(() => server.close());

	return {
		...team,
		server,
		url: `http://127.0.0.1:${server.httpServer.address().port}`,
		/** Every file the team holds and what's in it, apart from what feeds leave in .logs. */
		async contents() {
			const files = {};
			for (const entry of await readdir(team.teamDir, { recursive: true, withFileTypes: true })) {
				const path = join(entry.parentPath, entry.name);
				if (entry.isFile() && !path.includes('/.logs/')) files[path] = await readFile(path, 'utf-8');
			}
			return files;
		},
	};
}
