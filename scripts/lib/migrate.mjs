import { copyFile, mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { withLock } from './lock.mjs';
import { lockPath } from './tasks/store.mjs';
import { pathExists } from './util.mjs';

/**
 * Upgrades a team's files when teamos changes what they hold.
 *
 * Each step is a file `migrations/NNN-name.mjs` exporting
 * `{ id, describe, run({ teamDir, dryRun, log, backup }) }`. The team's version
 * is `team/schema.json` `{ "version": N }`, the number of the last step that
 * ran; no file means 0. Steps run in order, and the version is written after
 * each, so an error leaves the team at the last step that finished.
 *
 * Rules for a step:
 *   - Running it twice must change nothing the second time: a step that failed
 *     half way runs again from its start.
 *   - `await backup(path)` before changing a file. It copies the file under
 *     `team/archives/migrations/<id>/`, once: a rerun keeps the original copy.
 *   - With `dryRun`, write nothing and log what it would do.
 *   - The code that reads the files must work whether or not the step has run.
 */

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'migrations');
const STEP_FILE = /^(\d{3})-[\w-]+\.mjs$/;

/** Holding the lock for a slow step is fine: its holder keeps it fresh. A second starter waits. */
const LOCK_TIMEOUT_MS = 5 * 60_000;

export function schemaPath(teamDir) {
	return join(teamDir, 'schema.json');
}

/** Step files in order: `[{ version, path }]`. Two with one number is a mistake in teamos. */
async function listSteps(dir) {
	const steps = [];
	for (const file of (await readdir(dir)).sort()) {
		const match = STEP_FILE.exec(file);
		if (!match || file.endsWith('.test.mjs')) continue;
		const version = Number(match[1]);
		if (steps.at(-1)?.version === version) throw new Error(`Two migrations are numbered ${match[1]}`);
		steps.push({ version, path: join(dir, file) });
	}
	return steps;
}

/** The version a new team starts at. */
export async function latestVersion(dir = MIGRATIONS_DIR) {
	return (await listSteps(dir)).at(-1)?.version ?? 0;
}

/** Missing is 0. Unreadable is an error: guessing 0 would replay steps on a team that had them. */
export async function readVersion(teamDir) {
	let raw;
	try {
		raw = await readFile(schemaPath(teamDir), 'utf-8');
	} catch (err) {
		if (err.code === 'ENOENT') return 0;
		throw err;
	}
	let version;
	try {
		version = JSON.parse(raw)?.version;
	} catch {
		/* reported below */
	}
	if (!Number.isInteger(version) || version < 0) {
		throw new Error(`${schemaPath(teamDir)} must hold { "version": <number> }; fix it by hand`);
	}
	return version;
}

export async function writeVersion(teamDir, version) {
	const path = schemaPath(teamDir);
	const tmp = `${path}.${process.pid}.tmp`;
	await writeFile(tmp, `${JSON.stringify({ version }, null, '\t')}\n`, 'utf-8');
	await rename(tmp, path);
}

function makeBackup(teamDir, id, dryRun) {
	return async (path) => {
		if (dryRun || !(await pathExists(path))) return;
		const target = join(teamDir, 'archives', 'migrations', id, relative(teamDir, path));
		if (await pathExists(target)) return;
		await mkdir(dirname(target), { recursive: true });
		await copyFile(path, target);
	};
}

/**
 * Run every step the team hasn't had.
 *
 * @param {Object} options
 * @param {string} options.teamDir
 * @param {boolean} [options.dryRun] — write nothing, only log
 * @param {(line: string) => void} [options.log]
 * @param {string} [options.dir] — where the steps are; tests pass their own
 * @returns {Promise<{ from: number, to: number, ran: string[] }>} — with dryRun, what would run
 */
export async function runMigrations({ teamDir, dryRun = false, log = console.log, dir = MIGRATIONS_DIR }) {
	const steps = await listSteps(dir);
	const latest = steps.at(-1)?.version ?? 0;
	const isCurrent = async () => {
		const version = await readVersion(teamDir);
		if (version > latest) log(`team/schema.json is at version ${version}, newer than this teamos (${latest}). Nothing to do.`);
		return version >= latest ? { from: version, to: version, ran: [] } : null;
	};

	const runSteps = async () => {
		// Another process may have done it while this one waited for the lock.
		const current = await isCurrent();
		if (current) return current;
		const from = await readVersion(teamDir);
		const ran = [];
		for (const { version, path } of steps) {
			if (version <= from) continue;
			const step = await import(pathToFileURL(path));
			log(`${dryRun ? 'Would run' : 'Running'} ${step.id}: ${step.describe}`);
			await step.run({ teamDir, dryRun, log: (line) => log(`  ${line}`), backup: makeBackup(teamDir, step.id, dryRun) });
			if (!dryRun) await writeVersion(teamDir, version);
			ran.push(step.id);
		}
		return { from, to: latest, ran };
	};

	// The lock is a file too, so a dry run goes without.
	if (dryRun) return runSteps();
	return (await isCurrent()) ?? withLock(lockPath(teamDir, 'migrate'), runSteps, { timeoutMs: LOCK_TIMEOUT_MS });
}
