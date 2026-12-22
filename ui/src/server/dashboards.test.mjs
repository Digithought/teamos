import assert from 'node:assert/strict';
import { symlink } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { loadConfigFromFile } from 'vite';
import { serveTeam } from './fixture.mjs';

test('the dashboards API over a real server', async (t) => {
	const team = await serveTeam(t);
	await team.dash('dashboard.json', { headline: 'All well', status: 'ok', layout: [{ panels: ['n', 'c'] }] });
	await team.dash('panels/n.json', { type: 'stats', items: { $feed: 'n', path: 'items' } });
	await team.dash('panels/c.json', { type: 'custom:box' });
	await team.dash('components/box.html', '<script>document.body.textContent = "hi"</script>');
	await team.dash('feeds/n.mjs', 'console.log(JSON.stringify({ items: [{ label: "Runs", value: 3 }] }))');
	await team.write('secret.html', 'not for the page');
	await symlink(join(team.teamDir, 'secret.html'), join(team.teamDir, 'members/Ada/dashboard/components/link.html'));

	const call = async (path, options) => {
		const res = await fetch(team.url + path, options);
		return { status: res.status, type: res.headers.get('content-type'), cors: res.headers.get('access-control-allow-origin'), text: await res.text() };
	};

	await t.test('gives the overview and one dashboard', async () => {
		const overview = JSON.parse((await call('/api/dashboards')).text);
		assert.deepEqual(overview.map((row) => [row.member ?? row.name, row.headline]), [['Ada', 'All well']]);

		const refreshed = await call('/api/dashboards/Ada/refresh', { method: 'POST' });
		assert.equal(refreshed.status, 200);
		// It answers at once with what it has, and the page asks again while a feed is running.
		let view = JSON.parse(refreshed.text);
		for (let i = 0; view.pending && i < 50; i++) {
			await sleep(100);
			view = JSON.parse((await call('/api/dashboards/Ada')).text);
		}
		assert.equal(view.sections[0].panels[0].props.items[0].value, 3);
	});

	await t.test('hands out a component as JSON, never as a page', async () => {
		const component = await call('/api/dashboards/Ada/components/box');
		assert.equal(component.status, 200);
		assert.match(component.type, /^application\/json/);
		assert.match(JSON.parse(component.text).html, /<script>/);
	});

	await t.test('shows a list it cannot read as an error, not as empty', async () => {
		await team.write('members/Ada/todo.json', 'oops');
		const ada = JSON.parse((await call('/api/members')).text).find((m) => m.name === 'Ada');
		assert.equal(ada.todoCount, null);
		assert.match(JSON.parse((await call('/api/members/Ada')).text).todos.error, /not a valid todo list/);
		assert.equal((await call('/api/members/Ada/todos')).status, 500);
		await team.write('members/Ada/todo.json', '{"items":[]}');
	});

	await t.test('refuses names that lead elsewhere', async () => {
		for (const path of [
			'/api/dashboards/..%2f..',
			'/api/dashboards/..%2fAda',
			'/api/dashboards/Nobody',
			'/api/dashboards/Ada/components/..%2f..%2f..%2f..%2fsecret',
			'/api/dashboards/Ada/components/link',
			'/api/dashboards/Ada/components/box%00',
			'/api/dashboards/%E0%A4%A',
			'/api/dashboards/Ada/feeds/n',
		]) {
			const { status, text } = await call(path);
			assert.ok(status >= 400 && status < 500, `${path} gave ${status}`);
			assert.doesNotMatch(text, /not for the page/);
		}
	});

	await t.test('refuses a sandboxed frame, whose origin is "null", for reads and writes alike', async () => {
		const before = await team.contents();
		const headers = { Origin: 'null', 'Sec-Fetch-Site': 'cross-site' };
		for (const path of ['/api/members', '/api/me', '/api/dashboards', '/api/dashboards/Ada', '/api/members/Nate/inbox']) {
			const { status, cors } = await call(path, { headers });
			assert.equal(status, 403, path);
			assert.equal(cors, null, path);
		}
		const body = JSON.stringify({ from: 'Nate', to: ['Ada'], subject: 'x', body: 'x' });
		for (const type of ['application/json', 'text/plain']) {
			for (const origin of [headers, { Origin: 'null' }]) {
				const { status } = await call('/api/messages', { method: 'POST', headers: { ...origin, 'Content-Type': type }, body });
				assert.equal(status, 403, `${type} ${JSON.stringify(origin)}`);
			}
		}
		for (const [method, path] of [
			['POST', '/api/chat/sessions'],
			['POST', '/api/cycle/stop'],
			['PUT', '/api/members/Ada/todos'],
			['DELETE', '/api/members/Ada'],
			['POST', '/api/dashboards/Ada/refresh'],
		]) {
			assert.equal((await call(path, { method, headers })).status, 403, `${method} ${path}`);
		}
		// Asking first doesn't help: the preflight answer names no origin a frame has.
		const preflight = await call('/api/messages', {
			method: 'OPTIONS',
			headers: { ...headers, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type' },
		});
		assert.ok(!['*', 'null'].includes(preflight.cors));
		assert.deepEqual(await team.contents(), before);
	});
});

// Vite's default is the whole workspace, so in a project that is one, /@fs/…/team/…/box.html
// would open a member's component as a page of this origin. This checkout may be in no workspace,
// where the default happens to be right, so the test reads what the file itself says.
test('Vite serves files from ui/ alone', async () => {
	const ui = fileURLToPath(new URL('../..', import.meta.url));
	const { config } = await loadConfigFromFile({ command: 'serve', mode: 'development' }, join(ui, 'vite.config.ts'));
	assert.deepEqual(config.server.fs?.allow?.map((dir) => join(dir, '/')), [join(ui, '/')]);
	assert.notEqual(config.server.fs.strict, false);
});
