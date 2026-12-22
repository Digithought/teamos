#!/usr/bin/env node
/**
 * Upgrade a team's files to what this version of teamos expects. The loop does
 * this by itself at startup; run it by hand to look first.
 *
 * Usage (from the project root, or with TEAMOS_TEAM_DIR set):
 *   node teamos/scripts/migrate.mjs             run every step the team hasn't had
 *   node teamos/scripts/migrate.mjs --dry-run   say what would change, write nothing
 */
import { join } from 'node:path';
import { runMigrations } from './lib/migrate.mjs';
import { pathExists } from './lib/util.mjs';

const USAGE = 'Usage: node teamos/scripts/migrate.mjs [--dry-run]';

async function main() {
	const args = process.argv.slice(2);
	if (args.includes('--help')) return console.log(USAGE);
	const unknown = args.find((a) => a !== '--dry-run');
	if (unknown) throw new Error(`Unknown option ${unknown}\n${USAGE}`);

	const teamDir = process.env.TEAMOS_TEAM_DIR || join(process.cwd(), 'team');
	if (!(await pathExists(join(teamDir, 'members.json')))) throw new Error(`No team at ${teamDir}`);

	const dryRun = args.includes('--dry-run');
	const { from, to, ran } = await runMigrations({ teamDir, dryRun });
	if (ran.length === 0) console.log(`Up to date (version ${to}).`);
	else console.log(dryRun ? `Would go from version ${from} to ${to}. Nothing was written.` : `Now at version ${to} (was ${from}).`);
}

main().catch((err) => {
	console.error(err.message);
	process.exit(1);
});
