import { execSync, spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { unlink, writeFile } from 'node:fs/promises';
import { gitAuthorEnv } from '../git-author.mjs';
import { taskEnded } from '../notes/store.mjs';
import { createAuggieAdapter } from './auggie.mjs';
import { createClaudeAdapter } from './claude.mjs';
import { createCursorAdapter } from './cursor.mjs';

const IDLE_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes with no output → assume hung
const ANOTHER_TURN_MS = 10 * 1000; // see `finish` in runAgent

/**
 * Force-kill a child process and all its descendants.
 *
 * On Windows we spawn agents with `shell: true`, which means `child` is
 * `cmd.exe` wrapping the actual agent (often a Node process behind a `.cmd`
 * shim). A plain `child.kill()` only terminates cmd.exe — the agent is
 * orphaned, keeps running, and may hold log/prompt files or pipes open.
 * `taskkill /T /F` walks the process tree and force-kills every descendant.
 * On POSIX, `child.kill('SIGKILL')` is sufficient because the runner does
 * not detach into its own process group.
 */
function killTree(child) {
	if (!child || child.killed || child.exitCode != null) return;
	if (process.platform === 'win32') {
		try {
			execSync(`taskkill /pid ${child.pid} /T /F`, { stdio: 'ignore' });
		} catch {
			try {
				child.kill('SIGKILL');
			} catch {
				/* already gone */
			}
		}
	} else {
		try {
			child.kill('SIGKILL');
		} catch {
			/* already gone */
		}
	}
}

/** Agent adapter registry. */
const agents = {
	claude: createClaudeAdapter,
	cursor: createCursorAdapter,
	auggie: createAuggieAdapter,
};

/** Adapters that can continue a finished session (`options.resume` in runAgent). */
const RESUMABLE = new Set(['claude']);

/** Whether `agentName` can resume a session. */
export function agentSupportsResume(agentName) {
	return RESUMABLE.has(agentName);
}

/** Adapters whose runs can be sent notes (`options.notes` in runAgent). */
const TAKES_NOTES = new Set(['claude']);

/** Whether a person can send `agentName` a note while it runs. */
export function agentTakesNotes(agentName) {
	return TAKES_NOTES.has(agentName);
}

/** Get list of available agent names. */
export function getAvailableAgents() {
	return Object.keys(agents);
}

/**
 * Build the env vars the MCP server reads, merged onto the runner's env so
 * `${TEAMOS_MEMBER_NAME}` interpolation in the project's static `.mcp.json`
 * (installed by `init.mjs`) resolves to the active member for this cycle.
 */
export function buildMcpEnv(mcpContext) {
	if (!mcpContext) return process.env;
	return {
		...process.env,
		...gitAuthorEnv(mcpContext.memberName),
		TEAMOS_TEAM_DIR: mcpContext.teamDir,
		TEAMOS_MEMBER_NAME: mcpContext.memberName,
		TEAMOS_MESSAGING_ADAPTER: mcpContext.messagingAdapterName || 'file',
		TEAMOS_TASKS_ADAPTER: mcpContext.tasksAdapterName || 'file',
		TEAMOS_SCHEDULE_ADAPTER: mcpContext.scheduleAdapterName || 'file',
		TEAMOS_TRIGGERS_ADAPTER: mcpContext.triggersAdapterName || 'file',
		TEAMOS_WATCHES_ADAPTER: mcpContext.watchesAdapterName || 'file',
	};
}

/**
 * Write prompt to a temp instruction file, spawn the agent, tee output to log. Returns exit code.
 * @param {string} agentName - Agent adapter name (claude, cursor, auggie)
 * @param {string} prompt - Full prompt text
 * @param {string} cwd - Working directory for the agent
 * @param {string} logFile - Path to write agent output log
 * @param {Object} [mcpContext] - Optional MCP context for messaging tools
 * @param {string} [mcpContext.teamDir] - Path to team/ directory
 * @param {string} [mcpContext.memberName] - Member name for this cycle
 * @param {Object} [options] - Spawn options used by callers that are not the cycle path
 * @param {Object} [options.agentOptions] - Extra options handed to the agent adapter
 * @param {Object} [options.env] - Env vars layered over the runner's own (chat account credentials)
 * @param {(event: Object) => void} [options.onEvent] - Called per structured stream event
 * @param {AbortSignal} [options.signal] - Tree-kills the child when aborted
 * @param {boolean} [options.quiet] - Keep the agent's output out of the runner's stdio
 * @param {{ sessionId: string, message: string }} [options.resume] - continue a session instead
 *   of starting a cycle (only for agentSupportsResume agents; `prompt` is still the system prompt)
 * @param {(sessionId: string) => void} [options.onSession] - told the session id once known
 * @param {{ dir: string }} [options.notes] - the run in notes/store.mjs whose notes the agent gets
 *   (only for agentTakesNotes agents)
 * @param {(pid: number) => void} [options.onSpawn] - told the agent's process id
 */
export async function runAgent(agentName, prompt, cwd, logFile, mcpContext, options = {}) {
	const adapter = agents[agentName];
	if (!adapter) {
		console.error(`Unknown agent: ${agentName}. Available: ${Object.keys(agents).join(', ')}`);
		process.exit(1);
	}

	const instructionFile = logFile.replace(/\.log$/, '.prompt.md');
	await writeFile(instructionFile, prompt, 'utf-8');

	if (options.resume && !agentSupportsResume(agentName)) throw new Error(`Agent ${agentName} cannot resume a session`);
	const adapterResult = adapter(instructionFile, prompt, {
		cwd,
		...(options.agentOptions ?? {}),
		resume: options.resume,
		notes: Boolean(options.notes),
	});
	const logStream = createWriteStream(logFile, { flags: 'a' });
	const { cmd, args, shellCmd, formatStream } = adapterResult;

	const spawnEnv = {
		...buildMcpEnv(mcpContext),
		...(options.env ?? {}),
		...(options.notes ? { TEAMOS_NOTES_DIR: options.notes.dir } : {}),
	};
	const spawnArgs = shellCmd
		? [shellCmd, [], { cwd, stdio: ['ignore', 'pipe', 'pipe'], shell: true, env: spawnEnv }]
		: [cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], shell: false, env: spawnEnv }];

	try {
		return await new Promise((resolve, reject) => {
			const child = spawn(...spawnArgs);
			if (child.pid) options.onSpawn?.(child.pid);
			let idleTimer = null;
			let resultExitCode = null;
			let settled = false;
			const backgroundAgents = new Set();
			let agentJustEnded = false;
			let finishTimer = null;
			let heldResult = null;

			// A caller that owns the child's lifetime (the dashboard chat pane,
			// whose client can disconnect mid-turn) aborts instead of waiting out
			// the idle timeout. The kill lands on the whole tree; `close` still
			// settles the promise, so there is one exit path either way.
			const onAbort = () => killTree(child);
			options.signal?.addEventListener('abort', onAbort, { once: true });
			if (options.signal?.aborted) onAbort();

			function settle(code) {
				if (settled) return;
				settled = true;
				options.signal?.removeEventListener('abort', onAbort);
				clearTimeout(idleTimer);
				clearTimeout(finishTimer);
				if (heldResult) writeOut(heldResult);
				logStream.end(`\n[runner] Agent exited with code ${code}\n`);
				logStream.once('finish', () => resolve(code));
				logStream.once('error', () => resolve(code));
			}

			function resetIdleTimer() {
				if (idleTimer) clearTimeout(idleTimer);
				idleTimer = setTimeout(() => {
					const msg = `\n[runner] Agent idle for ${IDLE_TIMEOUT_MS / 60000}min — killing as hung.\n`;
					process.stderr.write(msg);
					logStream.write(msg);
					killTree(child);
				}, IDLE_TIMEOUT_MS);
			}

			resetIdleTimer();

			function writeOut(text) {
				if (!options.quiet) process.stdout.write(text);
				if (!logStream.write(text)) {
					child.stdout.pause();
					logStream.once('drain', () => child.stdout.resume());
				}
			}

			// While the agent waits for background sub-agents, a hook waits with it for a note
			// (notes/hook.mjs). That makes Claude Code print its results as soon as the last sub-agent
			// ends, before the turn in which the agent reads what it returned instead of after. So a
			// result that comes straight after a sub-agent's end is final only if no turn follows.
			function finish(text) {
				if (!agentJustEnded) {
					if (text) writeOut(text);
					killTree(child);
					return;
				}
				heldResult = text;
				clearTimeout(finishTimer);
				finishTimer = setTimeout(() => killTree(child), ANOTHER_TURN_MS);
			}

			function anotherTurn() {
				clearTimeout(finishTimer);
				finishTimer = null;
				heldResult = null;
				resultExitCode = null;
				resetIdleTimer();
			}

			function processLine(line) {
				if (!formatStream) {
					writeOut(`${line}\n`);
					return;
				}
				const result = formatStream(line);
				if (result.sessionId) options.onSession?.(result.sessionId);
				if (options.notes) {
					for (const id of result.backgroundAgents ?? []) backgroundAgents.add(id);
					if (result.endedTask) {
						taskEnded(options.notes, result.endedTask);
						if (backgroundAgents.has(result.endedTask)) agentJustEnded = true;
					}
					if (result.turn) {
						agentJustEnded = false;
						if (finishTimer) anotherTurn();
					}
				}
				if (result.text && !result.done) writeOut(result.text);
				if (options.onEvent) {
					for (const event of result.events ?? []) options.onEvent(event);
				}
				if (result.done) {
					resultExitCode = result.exitCode ?? 0;
					clearTimeout(idleTimer);
					// Tree-kill on the `result` message rather than waiting for a
					// graceful exit. On Windows, Claude sometimes leaves MCP server
					// children (chrome-devtools-mcp, playwright-mcp, plus our own
					// teamos-tools mcp-server.mjs) running after a clean exit,
					// leaking ~150 MB each across many ticket runs and eventually
					// starving the system enough that the VS Code pty host crashes
					// and every terminal disconnects. taskkill /T /F walks the
					// descendants and reaps them while the parent PID is still
					// valid.
					finish(result.text);
				}
			}

			let buf = '';
			child.stdout.on('data', (chunk) => {
				if (resultExitCode == null) resetIdleTimer();
				buf += chunk.toString();
				const lines = buf.split('\n');
				buf = lines.pop() ?? '';
				for (const line of lines) processLine(line);
			});

			child.stderr.on('data', (chunk) => {
				if (resultExitCode == null) resetIdleTimer();
				if (!options.quiet) process.stderr.write(chunk);
				logStream.write(chunk);
			});

			child.on('error', (err) => {
				const label = shellCmd ? 'agent' : cmd;
				options.signal?.removeEventListener('abort', onAbort);
				console.error(`Failed to spawn ${label}: ${err.message}`);
				logStream.end(`\n[runner] Agent spawn error: ${err.message}\n`);
				logStream.once('finish', () => reject(err));
				logStream.once('error', () => reject(err));
			});

			child.on('close', (code) => {
				if (buf) processLine(buf.trimEnd());
				settle(resultExitCode ?? code ?? 1);
			});
		});
	} finally {
		if (!options.quiet) process.stdout.write('\x1b[0m');
		await unlink(instructionFile).catch(() => {});
	}
}
