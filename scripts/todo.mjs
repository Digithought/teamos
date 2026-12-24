#!/usr/bin/env node
/**
 * Read and change task lists from a shell, for people and host scripts. Agents
 * use the MCP tools instead. Both go through the same adapter; see docs/tasks.md.
 */
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { loadConfig, loadDotEnv, resolveEnvVars } from './lib/config.mjs';
import { createMessagingAdapter } from './lib/messaging/index.mjs';
import { PRIORITY_ORDER } from './lib/scheduler.mjs';
import { isOverdue } from './lib/tasks/deadline.mjs';
import { CLOSE_OUTCOMES, TaskError } from './lib/tasks/file.mjs';
import { createTasksAdapter } from './lib/tasks/index.mjs';
import { pathExists } from './lib/util.mjs';

const USAGE = `Usage (from the project root, or with TEAMOS_TEAM_DIR set):

  node teamos/scripts/todo.mjs list     --as <member> [--assigned]
  node teamos/scripts/todo.mjs assign   --as <member> --to <member> --title <text> --priority <p>
                                        [--default <text> --default-by <date>] [--message <id>]
                                        [--project <code>] [--urgent] [--main-loop]   < description
  node teamos/scripts/todo.mjs complete --as <member> <id>                     < answer
  node teamos/scripts/todo.mjs close    --as <member> --on <member> <id> --outcome <o>   < note

  --as        who you are: whose list to read or complete, or who is asking
  --assigned  list what --as has asked of others, instead of their own list
  --to        whose list the new task goes on. A human's needs --default and --default-by
  --on        whose list the task to close is on
  --priority  ${PRIORITY_ORDER.join(', ')}
  --outcome   ${CLOSE_OUTCOMES.join(', ')}
  --main-loop only the main loop can do it, not a lane: it needs a browser, a test suite, a build or a dev server
  --json      print JSON

The description, answer or note (markdown) is read from stdin. "assign" needs a
description or --message; "complete" needs an answer only when someone else
assigned the task.`;

class UsageError extends Error {}

const need = (value, flag) => {
	if (!value) throw new UsageError(`${flag} is required`);
	return value;
};

/** What was piped in, or nothing when run at a terminal. */
async function readStdin() {
	if (process.stdin.isTTY) return undefined;
	const chunks = [];
	for await (const chunk of process.stdin) chunks.push(chunk);
	return Buffer.concat(chunks).toString('utf-8').trim() || undefined;
}

function formatItem(item) {
	const lines = [`[${item.priority}]${item.status === 'blocked' ? ' [BLOCKED]' : ''}${item.mainLoop ? ' [main loop]' : ''} ${item.title}`, `  id: ${item.id}`];
	if (item.member) lines.push(`  on: ${item.member}`);
	if (item.from && !item.member) lines.push(`  from: ${item.from}`);
	if (item.default) lines.push(`  ${item.overdue ? 'OVERDUE, ' : ''}default after ${item.defaultBy}: ${item.default}`);
	if (item.messageId) lines.push(`  message: ${item.messageId}`);
	return lines.join('\n');
}

const COMMANDS = {
	async list(tasks, me, { values }) {
		const items = values.assigned
			? await tasks.listAssignedTodos(me)
			: (await tasks.listTodos(me)).map((i) => ({ ...i, overdue: isOverdue(i) }));
		return { json: items, text: items.map(formatItem).join('\n') || 'Nothing.' };
	},
	async assign(tasks, me, { values }) {
		const result = await tasks.assignTodo(me, {
			member: need(values.to, '--to'),
			title: values.title,
			priority: values.priority,
			description: await readStdin(),
			messageId: values.message,
			default: values.default,
			defaultBy: values['default-by'],
			projectCode: values.project,
			urgent: values.urgent,
			mainLoop: values['main-loop'],
		});
		return { json: result, text: result.id };
	},
	async complete(tasks, me, { id }) {
		const result = await tasks.completeTodo(me, need(id, '<id>'), { answer: await readStdin() });
		return { json: { id, ...result }, text: result.messageId ? `Completed; answer sent as ${result.messageId}` : 'Completed' };
	},
	async close(tasks, me, { id, values }) {
		const input = { member: need(values.on, '--on'), id: need(id, '<id>'), outcome: values.outcome, note: await readStdin() };
		const result = await tasks.closeAssignedTodo(me, input);
		return { json: { id, ...result }, text: result.messageId ? `Closed; note sent as ${result.messageId}` : 'Closed' };
	},
};

async function main() {
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: {
			as: { type: 'string' },
			assigned: { type: 'boolean' },
			to: { type: 'string' },
			on: { type: 'string' },
			title: { type: 'string' },
			priority: { type: 'string' },
			default: { type: 'string' },
			'default-by': { type: 'string' },
			message: { type: 'string' },
			project: { type: 'string' },
			urgent: { type: 'boolean' },
			'main-loop': { type: 'boolean' },
			outcome: { type: 'string' },
			json: { type: 'boolean' },
			help: { type: 'boolean' },
		},
	});
	if (values.help) return console.log(USAGE);
	const [name, id, ...extra] = positionals;
	const command = Object.hasOwn(COMMANDS, name ?? '') ? COMMANDS[name] : null;
	if (!command) throw new UsageError(name ? `Unknown command "${name}"` : 'Say what to do');
	if (extra.length > 0) throw new UsageError(`Unexpected "${extra[0]}"; quote text with spaces`);

	const teamDir = process.env.TEAMOS_TEAM_DIR || join(process.cwd(), 'team');
	const repoRoot = join(teamDir, '..');
	if (!(await pathExists(join(teamDir, 'members.json')))) throw new Error(`No team at ${teamDir}`);
	loadDotEnv(repoRoot);
	const config = resolveEnvVars(await loadConfig(repoRoot));
	const messaging = await createMessagingAdapter(config.messaging?.adapter || 'file', config, teamDir);
	const tasks = await createTasksAdapter(config.tasks?.adapter || 'file', config, teamDir, { messaging });

	const me = need(values.as, '--as');
	// Set in every agent's environment. An agent's identity is fixed here as it is in the MCP server.
	const agent = process.env.TEAMOS_MEMBER_NAME;
	if (agent && agent !== me) throw new Error(`You are ${agent}; --as ${me} is refused. Use the MCP task tools.`);
	if (!(await pathExists(join(teamDir, 'members', me))) && name === 'list') throw new Error(`${me} has no directory in ${teamDir}/members`);
	const { json, text } = await command(tasks, me, { id, values });
	console.log(values.json ? JSON.stringify(json, null, '\t') : text);
}

main().catch((err) => {
	const isUsage = err instanceof UsageError || err.code?.startsWith('ERR_PARSE_ARGS');
	console.error(err instanceof TaskError || !isUsage ? err.message : `${err.message}\n\n${USAGE}`);
	process.exit(1);
});
