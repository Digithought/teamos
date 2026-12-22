import { join } from 'node:path';
import { memberRoot } from '../dashboards/files.mjs';
import { readDashboard, setPanel } from '../dashboards/store.mjs';
import { FileTasksAdapter } from '../tasks/file.mjs';
import { loadMembers } from '../work-detection.mjs';

export const id = '002-dashboards';
export const describe = 'give each active AI member a starter dashboard, and a task to build its own';

const TODO = {
	title: 'Build your dashboard',
	priority: 'later',
	description:
		'Your dashboard is the page the human reads to see how your long-running work stands. It has one starter panel now. ' +
		'Read `teamos/agent-rules/dashboard.md`, replace the starter panel with your own, and complete this task.',
};

const STARTER = {
	id: 'starter',
	type: 'markdown',
	text: 'Nothing here yet. Building this page is on my task list.',
};

export async function run({ teamDir, dryRun, log, backup }) {
	const tasks = new FileTasksAdapter(teamDir);
	let made = 0;
	for (const { name: member } of await loadMembers(teamDir)) {
		try {
			await memberRoot(teamDir, member);
		} catch {
			log(`${member}: skipped, it has no folder under members/`);
			continue;
		}
		if ((await readDashboard(teamDir, member)).exists) continue;
		log(`${member}: starter dashboard and a "${TODO.title}" task`);
		made++;
		if (dryRun) continue;
		// The task first: the dashboard is what marks a member as done, so a run
		// that stops between the two picks up here instead of losing the task.
		if (!(await tasks.listTodos(member)).some((t) => t.title === TODO.title)) {
			await backup(join(teamDir, 'members', member, 'todo.json'));
			await tasks.addTodo(member, TODO);
		}
		await setPanel(teamDir, member, STARTER);
	}
	log(`${made} dashboard(s)${dryRun ? ' would be' : ''} started`);
}
