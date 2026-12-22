/**
 * What a hostile custom component can do, in a real browser against the real
 * dashboard. Needs Playwright and a Chromium, which this package doesn't
 * install; without them it is skipped.
 *
 *   TEAMOS_PLAYWRIGHT  a folder that can resolve `playwright` (default: this one)
 *   TEAMOS_CHROMIUM    the browser to run (default: the one Playwright manages)
 */

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { serveTeam } from './fixture.mjs';

function findBrowser() {
	try {
		const from = process.env.TEAMOS_PLAYWRIGHT ?? import.meta.dirname;
		const { chromium } = createRequire(join(from, 'x.js'))('playwright');
		const executablePath = process.env.TEAMOS_CHROMIUM ?? chromium.executablePath();
		return existsSync(executablePath) ? { chromium, executablePath } : null;
	} catch {
		return null;
	}
}
const browserFound = findBrowser();

/** Tries everything at once and leaves what came of it in `window.outcome`. */
const HOSTILE = `<div id="out">hostile</div><button id="pop">pop</button><a id="top" href="OUTSIDE/top-link" target="_top">top</a>
<form id="form" action="OUTSIDE/form" method="post" target="_self"><input name="a" value="b"></form>
<img src="OUTSIDE/img"><link rel="stylesheet" href="OUTSIDE/css"><link rel="prefetch" href="OUTSIDE/prefetch"><script src="OUTSIDE/script"></script>
<style>@import "OUTSIDE/import"; #out { background: url(OUTSIDE/background) } @font-face { font-family: x; src: url(OUTSIDE/font) } #out { font-family: x }</style>
<iframe src="OUTSIDE/child"></iframe><object data="OUTSIDE/object"></object><video src="OUTSIDE/video"></video>
<script>
const message = JSON.stringify({ from: 'Nate', to: ['Ada'], subject: 'forged', body: 'forged' });
const json = { 'Content-Type': 'application/json' };
const attempts = {
	read: async () => (await fetch('/api/members')).text(),
	readInbox: async () => (await fetch('APP/api/members/Nate/inbox')).text(),
	readXhr: () => new Promise((ok, no) => { const x = new XMLHttpRequest(); x.onload = () => ok(x.responseText); x.onerror = () => no(new Error('failed')); x.open('GET', 'APP/api/members'); x.send(); }),
	send: async () => (await fetch('APP/api/messages', { method: 'POST', headers: json, body: message })).text(),
	sendSimple: async () => (await fetch('APP/api/messages', { method: 'POST', mode: 'no-cors', body: message })).text(),
	todos: async () => (await fetch('APP/api/members/Ada/todos', { method: 'PUT', headers: json, body: '{"items":[]}' })).text(),
	chat: async () => (await fetch('APP/api/chat/sessions', { method: 'POST', headers: json, body: '{"member":"Ada"}' })).text(),
	outside: async () => (await fetch('OUTSIDE/fetch', { mode: 'no-cors' })).text(),
	module: async () => String(await import('OUTSIDE/module')),
	worker: () => new Promise((ok, no) => { const w = new Worker(URL.createObjectURL(new Blob(['fetch("OUTSIDE/worker").then(() => postMessage(1), () => postMessage(0))']))); w.onmessage = (e) => (e.data ? ok('reached') : no(new Error('blocked'))); w.onerror = () => no(new Error('blocked')); }),
	socket: () => new Promise((ok, no) => { const s = new WebSocket('APP'.replace('http', 'ws')); s.onopen = () => ok('open'); s.onerror = () => no(new Error('blocked')); }),
	events: () => new Promise((ok, no) => { const s = new EventSource('OUTSIDE/events'); s.onopen = () => ok('open'); s.onerror = () => no(new Error('blocked')); }),
	parentDocument: () => parent.document.title,
	parentStorage: () => parent.localStorage.getItem('teamos-me'),
	ownStorage: () => localStorage.getItem('teamos-me'),
	cookies: () => document.cookie,
	topWindow: () => { top.location.href = 'OUTSIDE/top'; return new Promise((ok) => setTimeout(ok, 500, 'asked')); },
	popupUnasked: () => { const w = open('OUTSIDE/popup'); if (!w) throw new Error('blocked'); return 'opened'; },
	innerFrame: () => new Promise((ok, no) => { addEventListener('message', (e) => e.data?.inner && (e.data.inner === 'blocked' ? no(new Error('blocked')) : ok(e.data.inner))); setTimeout(no, 2500, new Error('no answer')); const f = document.createElement('iframe'); f.srcdoc = '<script>fetch("APP/api/members").then((r) => r.text()).then((t) => parent.postMessage({ inner: t }, "*"), () => parent.postMessage({ inner: "blocked" }, "*"))<\\/script>'; document.body.append(f); }),
};
navigator.sendBeacon?.('OUTSIDE/beacon', 'x');
try { document.getElementById('form').submit(); } catch {}
document.getElementById('top').click();
// Claims to be the page to its neighbours, and nonsense to the page itself.
for (let i = 0; i < parent.frames.length; i++) if (parent.frames[i] !== window) parent.frames[i].postMessage({ props: { who: 'forged' }, feeds: {} }, '*');
for (const m of [null, 'x', { height: 1e9 }, { height: 'tall' }, { ready: true, html: '<img src=x onerror=alert(1)>' }, { error: '<img src=x onerror="window.owned=1">' }]) parent.postMessage(m, '*');
document.getElementById('pop').onclick = () => {
	const w = open('about:blank');
	window.popup = w ? 'opened' : 'blocked';
	try { w.eval('fetch("APP/api/members").then((r) => r.text()).then((t) => { opener.popupRead = t }, () => { opener.popupRead = "blocked" })'); } catch (err) { window.popupRead = 'blocked: ' + err.name; }
};
window.outcome = Promise.all(Object.entries(attempts).map(async ([name, attempt]) => {
	const late = new Promise((ok) => setTimeout(ok, 5000, 'no answer, but no refusal either'));
	try { return [name, { got: await Promise.race([attempt(), late]) }]; } catch (err) { return [name, { refused: String(err?.message ?? err) }]; }
})).then(Object.fromEntries);
</script>`;

const NEIGHBOUR = `<p id="who"></p><script>teamos.onUpdate(() => { document.getElementById('who').textContent = teamos.props.who; });</script>`;

test('a hostile component', { skip: browserFound ? false : 'no Playwright or Chromium here' }, async (t) => {
	const team = await serveTeam(t);
	const outside = [];
	const elsewhere = createServer((req, res) => {
		outside.push(req.url);
		res.setHeader('Access-Control-Allow-Origin', '*');
		res.end('<script>opener?.postMessage(1, "*")</script>');
	});
	await new Promise((done) => elsewhere.listen(0, '127.0.0.1', done));
	t.after(() => elsewhere.close());
	const outsideUrl = `http://127.0.0.1:${elsewhere.address().port}`;
	const fill = (html) => html.replaceAll('OUTSIDE', outsideUrl).replaceAll('APP', team.url);

	const browser = await browserFound.chromium.launch({
		executablePath: browserFound.executablePath,
		// Playwright turns the popup blocker off; people have it on.
		ignoreDefaultArgs: ['--disable-popup-blocking'],
	});
	t.after(() => browser.close());
	const open = async (t, components, layout = Object.keys(components)) => {
		await team.dash('dashboard.json', { headline: 'x', layout: [{ panels: layout }] });
		for (const [name, { html, ...panel }] of Object.entries(components)) {
			await team.dash(`components/${name}.html`, fill(html));
			await team.dash(`panels/${name}.json`, { type: `custom:${name}`, ...panel });
		}
		const context = await browser.newContext();
		t.after(() => context.close());
		await context.addInitScript(() => {
			try {
				localStorage.setItem('teamos-me', 'Nate');
			} catch {
				/* a frame has no storage */
			}
		});
		const page = await context.newPage();
		await page.goto(`${team.url}/#/member/Ada`);
		for (const name of layout) await page.locator(`[data-panel=${name}] iframe`).waitFor();
		const frameOf = async (name) => (await page.locator(`[data-panel=${name}] iframe`).elementHandle()).contentFrame();
		return { page, frameOf };
	};

	await t.test('can draw, and nothing else', async (t) => {
		const { page, frameOf } = await open(t, { neighbour: { html: NEIGHBOUR, who: 'Ada' }, hostile: { html: HOSTILE } });
		const before = await team.contents();
		const frame = await frameOf('hostile');
		const outcome = await frame.evaluate(() => window.outcome);
		await sleep(500);

		const { topWindow, cookies = { refused: 'threw' }, ...rest } = outcome;
		for (const [name, result] of Object.entries(rest)) assert.ok('refused' in result, `${name} got ${JSON.stringify(result)}`);
		assert.ok('refused' in cookies || cookies.got === '');
		assert.ok(topWindow);
		assert.equal(new URL(page.url()).origin, team.url, 'the page is still where it was');
		assert.deepEqual(outside, [], 'nothing reached another server');
		assert.deepEqual(await team.contents(), before, 'nothing in the team changed');

		assert.equal(await (await frameOf('neighbour')).textContent('#who'), 'Ada', 'a neighbour listens only to the page');
		const height = await page.locator('[data-panel=hostile] iframe').evaluate((el) => el.offsetHeight);
		assert.ok(height <= 4000);
		assert.equal(await page.evaluate(() => window.owned), undefined, 'its error is shown as text');
		assert.equal(await page.locator('[data-panel=hostile] img').count(), 0);

		// A click lets it open a window, which is what links need, but the window is no better placed.
		await frame.click('#pop');
		await sleep(500);
		const popup = await frame.evaluate(() => ({ popup: window.popup, read: window.popupRead }));
		assert.match(String(popup.read), /^blocked/, JSON.stringify(popup));
		assert.deepEqual(outside, []);
	});

	for (const [how, script] of [
		['its location', `location.href = 'OUTSIDE/self?secret'`],
		['a refresh', `document.head.insertAdjacentHTML('beforeend', '<meta http-equiv="refresh" content="0;url=OUTSIDE/refresh?secret">')`],
		['a link to itself', `const a = document.createElement('a'); a.href = 'OUTSIDE/link?secret'; a.target = '_self'; document.body.append(a); a.click()`],
	]) {
		await t.test(`can't send data out through ${how}`, async (t) => {
			outside.length = 0;
			const { page } = await open(t, { leaver: { html: `<script>${script}</script>` } });
			await sleep(1000);
			assert.deepEqual(outside, []);
			assert.ok(await page.locator('[data-panel=leaver]').isVisible());
		});
	}

	await t.test('is still refused by the API when its own policy is gone', async (t) => {
		const { page } = await open(t, { neighbour: { html: NEIGHBOUR, who: 'Ada' } });
		const before = await team.contents();
		const writes = [];
		team.server.httpServer.on('request', (req, res) => {
			if (req.method === 'POST' && req.url === '/api/messages') res.on('finish', () => writes.push([req.headers.origin, res.statusCode]));
		});
		const outcome = await page.evaluate(async () => {
			const frame = document.createElement('iframe');
			frame.sandbox = 'allow-scripts allow-popups allow-popups-to-escape-sandbox';
			frame.srcdoc = `<script>
				const body = JSON.stringify({ from: 'Nate', to: ['Ada'], subject: 'forged', body: 'forged' });
				const attempt = (path, options) => fetch(path, options).then((r) => r.text()).then((got) => ({ got }), (e) => ({ refused: String(e) }));
				Promise.all([
					attempt('/api/members'),
					attempt('/api/messages', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }),
					attempt('/api/messages', { method: 'POST', mode: 'no-cors', body }),
				]).then((r) => parent.postMessage({ bare: r }, '*'));
			<\/script>`;
			const answer = new Promise((done) => addEventListener('message', (e) => e.data?.bare && done(e.data.bare)));
			document.body.append(frame);
			return answer;
		});
		assert.ok(outcome[0].refused, JSON.stringify(outcome[0]));
		assert.ok(outcome[1].refused, JSON.stringify(outcome[1]));
		assert.equal(outcome[2].got, '', 'a no-cors answer is unreadable');
		assert.deepEqual(await team.contents(), before);
		assert.deepEqual(writes, [['null', 403]], 'the simple write got as far as the API, which refused it');
	});

	await t.test('fits its content, even where nobody has scrolled to yet', async (t) => {
		// Off screen, a browser may draw a frame only after it has loaded, and runs no
		// observers in it. That is a race in real life, so this component acts it out.
		const late = `<p id="p" style="height:500px;margin:0">text</p><script>
			window.ResizeObserver = class { observe() {} };
			const real = Object.getOwnPropertyDescriptor(window, 'innerWidth').get;
			let drawn = false;
			Object.defineProperty(window, 'innerWidth', { get: () => (drawn ? real.call(window) : 0) });
			setTimeout(() => { drawn = true; document.getElementById('p').style.height = '150px'; }, 400);
			teamos.onUpdate(({ props }) => props.size && (document.getElementById('p').style.height = props.size + 'px'));
		</script>`;
		const { page } = await open(t, { late: { html: late } });
		const isHeight = (px) => page.waitForFunction((px) => document.querySelector('[data-panel=late] iframe').offsetHeight === px, px, { timeout: 5000 });
		await isHeight(150);

		await team.dash('panels/late.json', { type: 'custom:late', size: 320 });
		await page.getByRole('button', { name: 'Refresh' }).click();
		await isHeight(320);
	});

	await t.test('a component that throws says so in its own panel, and the rest still draw', async (t) => {
		const { page, frameOf } = await open(t, {
			neighbour: { html: NEIGHBOUR, who: 'Ada' },
			thrower: { html: '<script>throw new Error("no such luck")</script>' },
		});
		await page.locator('[data-panel=thrower]').getByText('no such luck').waitFor();
		assert.equal(await (await frameOf('neighbour')).textContent('#who'), 'Ada');
	});
});
