import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER = join(dirname(fileURLToPath(import.meta.url)), 'mcp-server.mjs');

/** Send one request to a real teamos-tools server; resolves to the JSON-RPC response. */
export function request(teamDir, env, method, params) {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [SERVER], {
			env: { PATH: process.env.PATH, TEAMOS_TEAM_DIR: teamDir, ...env },
			stdio: ['pipe', 'pipe', 'ignore'],
		});
		let buf = '';
		const timer = setTimeout(() => {
			child.kill();
			reject(new Error('mcp-server did not answer'));
		}, 10_000);
		child.stdout.on('data', (chunk) => {
			buf += chunk;
			for (const line of buf.split('\n').slice(0, -1)) {
				const msg = JSON.parse(line);
				if (msg.id === 2) {
					clearTimeout(timer);
					child.kill();
					resolve(msg);
				}
			}
			buf = buf.slice(buf.lastIndexOf('\n') + 1);
		});
		child.on('error', reject);
		child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
		child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method, params })}\n`);
	});
}

/** Call one tool. `env.TEAMOS_MEMBER_NAME` is the caller's fixed identity, as in a cycle. */
export function callTool(teamDir, env, name, args) {
	return request(teamDir, env, 'tools/call', { name, arguments: args });
}
