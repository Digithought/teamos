import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { defineConfig } from 'vite';
import { teamosApi } from './src/server/api-plugin.js';

const here = dirname(fileURLToPath(import.meta.url));
const teamosRoot = resolve(here, '..');
const projectRoot = process.env.TEAMOS_PROJECT_ROOT || resolve(here, '../..');
const teamDir = resolve(projectRoot, 'team');

export default defineConfig(async () => {
	const { loadConfig, resolveEnvVars, loadDotEnv } = await import(
		pathToFileURL(resolve(teamosRoot, 'scripts/lib/config.mjs')).href
	);
	const { createMessagingAdapter } = await import(
		pathToFileURL(resolve(teamosRoot, 'scripts/lib/messaging/index.mjs')).href
	);
	const { createScheduleAdapter } = await import(
		pathToFileURL(resolve(teamosRoot, 'scripts/lib/schedule/index.mjs')).href
	);
	const { createTasksAdapter } = await import(pathToFileURL(resolve(teamosRoot, 'scripts/lib/tasks/index.mjs')).href);
	const { ChatSessions } = await import(pathToFileURL(resolve(teamosRoot, 'scripts/lib/chat/session.mjs')).href);
	const { createLogReader } = await import(pathToFileURL(resolve(teamosRoot, 'scripts/lib/logs.mjs')).href);
	const notes = await import(pathToFileURL(resolve(teamosRoot, 'scripts/lib/notes/store.mjs')).href);
	const { DashboardViews } = await import(pathToFileURL(resolve(teamosRoot, 'scripts/lib/dashboards/view.mjs')).href);
	const { updateJson } = await import(pathToFileURL(resolve(teamosRoot, 'scripts/lib/lock.mjs')).href);

	loadDotEnv(projectRoot);
	const config = resolveEnvVars(await loadConfig(projectRoot));
	const adapterName: string = config.messaging?.adapter || 'file';
	const scheduleAdapterName: string = config.schedule?.adapter || 'file';
	const messagingAdapter = await createMessagingAdapter(adapterName, config, teamDir);
	const scheduleAdapter = await createScheduleAdapter(scheduleAdapterName, config, teamDir);
	// The messaging adapter is passed on so answers are sent by the one the dashboard reads with.
	const tasksAdapter = await createTasksAdapter(config.tasks?.adapter || 'file', config, teamDir, { messaging: messagingAdapter });
	const chat = new ChatSessions({
		teamDir,
		repoRoot: projectRoot,
		adapters: { messaging: messagingAdapter, tasks: tasksAdapter, schedule: scheduleAdapter },
		config,
	});

	return {
		plugins: [
			svelte(),
			teamosApi({
				teamDir,
				updateJson,
				ticketsDir: resolve(projectRoot, 'tickets'),
				siblingDir: resolve(projectRoot, 'tess'),
				messagingAdapter,
				messagingAdapterName: adapterName,
				tasksAdapter,
				scheduleAdapter,
				scheduleAdapterName,
				auth: config.auth,
				chat,
				logs: createLogReader(teamDir),
				notes,
				dashboards: new DashboardViews({ teamDir, repoRoot: projectRoot, config }),
			}),
		],
		server: {
			port: 3003,
			allowedHosts: ['digithought-srv.boga-bearded.ts.net', 'digithought-srv.tail2d39e6.ts.net'],
			// Vite serves any file under these at /@fs/, HTML as a page of this origin. Its default is
			// the whole project, team/ included, where members write HTML that must never run here.
			fs: { allow: [here] },
		},
	};
});
