import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import {
	boundFeeds,
	isSafeUrl,
	isWebUrl,
	lookup,
	mergeFeed,
	PANEL_TYPES,
	resolveBindings,
	resolveStatus,
	validateDashboard,
	validatePanel,
	validateProps,
} from './schema.mjs';

const feeds = (data) => (name) => (Object.hasOwn(data, name) ? data[name] : undefined);

test('one good panel of each type passes', () => {
	const good = [
		{ type: 'stats', items: [{ label: 'Open', value: 3, delta: '-2', status: 'ok', trend: [1, 2, 3] }] },
		{ type: 'meter', unit: '%', max: 100, warnAt: 80, items: [{ label: 'acct1', detail: 'one@example.com', value: 27, pace: 'on pace for 62%', resets: '2026-12-26T16:00:00-07:00' }] },
		{ type: 'project', title: 'Editor', status: 'watch', summary: 's', next: 'n', refs: [{ label: 'PR', url: 'https://example.com' }] },
		{ type: 'projects', items: [{ title: 'Editor', status: 'done' }] },
		{ type: 'list', items: ['plain', { title: 'row', tag: 'PR', age: '4 days', url: '#/member/Ada' }], empty: 'Nothing waiting' },
		{ type: 'table', columns: ['a', { key: 'b', align: 'right' }], rows: [[1, null], { a: 1, b: 2 }] },
		{ type: 'chart', kind: 'line', x: ['Mon', 'Tue'], series: [{ name: 'x', values: [1, null] }] },
		{ type: 'timeline', items: [{ at: '2026-12-22', title: 'Shipped' }] },
		{ type: 'markdown', text: '**hi**' },
		{ type: 'links', items: [{ label: 'x', url: 'https://example.com' }] },
		{ type: 'custom:burn-down', feeds: ['x'], height: 200, anything: { goes: [1] } },
	];
	for (const panel of good) assert.deepEqual(validatePanel(panel), [], panel.type);
});

test('mistakes are named where they are', () => {
	const says = (panel, re) => assert.match(validatePanel(panel).join('\n'), re);
	says(null, /must be a JSON object/);
	says([], /must be a JSON object/);
	says({}, /type must be one of/);
	says({ type: 'constructor' }, /type must be one of/);
	says({ type: 'custom:../../x' }, /valid component name/);
	says({ type: 'stats' }, /items is required/);
	says({ type: 'stats', items: 3 }, /items must be a list/);
	says({ type: 'stats', items: [{ label: 'a', vlaue: 1 }] }, /items\[0\]\.value is required[\s\S]*vlaue is not a known field/);
	says({ type: 'meter', items: [{ label: 'a', value: '12' }] }, /items\[0\]\.value must be a number/);
	says({ type: 'meter', items: [{ label: 'a', value: 1, detail: 3, pace: 'x'.repeat(61) }] }, /items\[0\]\.detail must be text[\s\S]*items\[0\]\.pace /);
	says({ type: 'project', title: 'x', status: 'green' }, /status must be one of/);
	says({ type: 'list', items: [], feed: '../x' }, /must name a feed/);
	says({ type: 'list', items: { $feed: 'a/b' } }, /\$feed must name a feed/);
	says({ type: 'list', items: { $feed: 'a', where: 'x' } }, /not "where"/);
	says({ type: 'list', items: { $feed: 'a', map: { title: 3 } } }, /map must be/);
	says({ type: 'chart', kind: 'line', series: Array.from({ length: 9 }, () => ({ name: 'x', values: [1] })) }, /limit is 8/);
	says({ type: 'links', items: [{ label: 'x', url: 'javascript:alert(1)' }] }, /must be an http/);
});

test('urls: only the web, or a page of this dashboard', () => {
	for (const bad of ['javascript:alert(1)', ' javascript:alert(1)', 'JaVaScRiPt:x', 'data:text/html,x', 'file:///etc/passwd', '//evil', '/api/members', 'mailto:a@b.c', 7, null]) {
		assert.equal(isSafeUrl(bad), false, String(bad));
	}
	assert.equal(isSafeUrl('#/member/Ada'), true);
	assert.equal(isWebUrl('#/member/Ada'), false);
	assert.equal(isWebUrl('https://github.com/x/y/pull/1'), true);
});

test('lookup finds own properties only', () => {
	assert.equal(lookup({ a: [{ b: 3 }] }, 'a.0.b'), 3);
	assert.equal(lookup({}, 'constructor'), undefined);
	assert.equal(lookup({ a: 1 }, 'a.toString'), undefined);
	assert.equal(lookup([1, 2], 'length'), 2);
});

test('a map renames, joins and passes through row fields', () => {
	const usage = { accounts: [{ account: 'acct1', usedPct: 27, usedBy: 'tess', note: 'on pace', status: 'ok' }, { account: 'acct2', usedPct: 1, usedBy: '', note: 'x', status: 'watch' }] };
	const out = resolveBindings(
		{ items: { $feed: 'usage', path: 'accounts', map: { label: 'account', value: 'usedPct', note: ['usedBy', 'note'] } } },
		feeds({ usage }),
	);
	assert.deepEqual(out.items.map(({ label, value, note, status }) => ({ label, value, note, status })), [
		{ label: 'acct1', value: 27, note: 'tess · on pace', status: 'ok' },
		{ label: 'acct2', value: 1, note: 'x', status: 'watch' },
	]);
	assert.deepEqual(validateProps('meter', out), []);
});

test('feed data is not searched for bindings', () => {
	const out = resolveBindings({ x: { $feed: 'a' } }, feeds({ a: { $feed: 'b' }, b: 'secret' }));
	assert.deepEqual(out, { x: { $feed: 'b' } });
});

test('a link in feed data that is not http(s) goes; its row stays', () => {
	const rows = [{ title: 'bad', url: 'javascript:alert(1)' }, { title: 'in-app', url: '#/compose' }, { title: 'good', url: 'https://github.com/a/b/pull/1' }];
	const want = [{ title: 'bad' }, { title: 'in-app' }, { title: 'good', url: 'https://github.com/a/b/pull/1' }];
	assert.deepEqual(resolveBindings({ items: { $feed: 'f' } }, feeds({ f: rows })).items, want);
	assert.deepEqual(mergeFeed('list', {}, rows).items, want);
	// Renamed into place, or bound on its own.
	const renamed = resolveBindings({ items: { $feed: 'f', map: { url: 'href' } } }, feeds({ f: [{ title: 'x', href: 'javascript:1' }] }));
	assert.deepEqual(renamed.items.map((r) => r.url), [undefined]);
	assert.deepEqual(resolveBindings({ url: { $feed: 'f' } }, feeds({ f: 'data:text/html,x' })), {});
});

test("a panel's feed lies under what is written", () => {
	assert.deepEqual(mergeFeed('stats', { title: 'mine' }, { title: 'theirs', items: [] }), { title: 'mine', items: [] });
	assert.deepEqual(mergeFeed('table', { columns: ['a'] }, [{ a: 1 }]), { columns: ['a'], rows: [{ a: 1 }] });
});

test('missing data is dropped and named', () => {
	const missing = [];
	assert.deepEqual(resolveBindings({ a: { $feed: 'none' }, b: { $feed: 'f', path: 'x.y' } }, feeds({ f: {} }), missing), {});
	assert.equal(missing.length, 2);
});

test('$worst takes the worst, and what it cannot tell counts as watch', () => {
	const worst = { $worst: ['usage', 'server', { $feed: 'approvals', path: 'state' }] };
	assert.deepEqual([...boundFeeds({ status: worst })], ['usage', 'server', 'approvals']);
	const all = { usage: { status: 'ok' }, server: { status: 'done' }, approvals: { state: 'ok' } };
	assert.deepEqual(resolveStatus(worst, feeds(all)), { status: 'ok', because: [] });
	assert.deepEqual(resolveStatus(worst, feeds({ ...all, server: { status: 'trouble' }, usage: { status: 'watch' } })), { status: 'trouble', because: ['server'] });
	assert.deepEqual(resolveStatus(worst, feeds({ ...all, usage: undefined })), { status: 'watch', because: ['usage (no data)'] });
	assert.deepEqual(resolveStatus(worst, feeds({ ...all, usage: { status: 'fine' } })), { status: 'watch', because: ['usage (no status)'] });
	assert.deepEqual(resolveStatus(worst, feeds(all), (f) => f === 'server'), { status: 'watch', because: ['server (out of date)'] });
	assert.deepEqual(resolveStatus('trouble', feeds({})), { status: 'trouble', because: [] });
});

test('dashboard.json checks', () => {
	assert.deepEqual(validateDashboard({ headline: 'All well', status: { $worst: ['a'] }, layout: [{ title: 'x', panels: ['a-1'] }, { panels: [] }] }), []);
	const says = (d, re) => assert.match(validateDashboard(d).join('\n'), re);
	says([], /must be an object/);
	says({ status: 'done' }, /status must be one of/);
	says({ status: { $worst: [] } }, /1 to 20/);
	says({ status: { $worst: ['../x'] } }, /must name a feed/);
	says({ layout: [{ panels: ['../../profile'] }] }, /not a valid panel id/);
	says({ layout: [{ panels: ['a'] }, { panels: ['a'] }] }, /second time/);
	says({ layout: [{}] }, /panels is required/);
});

test('every example in docs/dashboards.md is one the tools would accept', async () => {
	const doc = await readFile(new URL('../../../docs/dashboards.md', import.meta.url), 'utf8');
	const examples = [...doc.matchAll(/^```json\n([\s\S]*?)^```$/gm)].map((m) => JSON.parse(m[1]));
	for (const example of examples) {
		assert.deepEqual(example.type ? validatePanel(example) : validateDashboard(example), [], JSON.stringify(example));
	}
	const shown = new Set(examples.map((e) => e.type));
	assert.deepEqual(Object.keys(PANEL_TYPES).filter((type) => !shown.has(type)), [], 'each type has an example');
});
