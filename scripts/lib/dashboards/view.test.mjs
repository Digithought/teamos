import assert from 'node:assert/strict';
import { symlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeTeam } from './fixture.mjs';
import { DashboardViews, WRITTEN_STALE_MS } from './view.mjs';

const DATA = '.logs/dashboards/Ada';
const byId = (view) => Object.fromEntries(view.sections.flatMap((s) => s.panels).map((p) => [p.id, p]));

/** View until no feed is running. */
async function settled(views, member = 'Ada') {
	for (let i = 0; i < 100; i++) {
		const v = await views.view(member);
		if (!v.pending) return v;
		await new Promise((r) => setTimeout(r, 30));
	}
	throw new Error('never settled');
}

test('a list from a feed: approvals waiting, then none', async (t) => {
	const team = await makeTeam(t);
	await team.dash('dashboard.json', { headline: 'x', status: { $worst: ['approvals'] } });
	await team.dash('panels/approvals.json', {
		type: 'list',
		title: 'Waiting for your approval',
		feed: 'approvals',
		items: { $feed: 'approvals', path: 'items', map: { tag: ['kind', 'ref'], note: 'allows' } },
		badge: { $feed: 'approvals', path: 'count' },
		empty: 'Nothing waiting',
	});
	const item = { kind: 'Pull request', title: 'New tool', ref: '#1', url: 'https://github.com/a/b/pull/1', allows: '', age: '4 days', status: 'watch' };
	await team.write(`${DATA}/approvals.json`, { items: [item, { ...item, title: 'Trap', url: 'javascript:alert(1)', allows: 'restart' }], count: 2, status: 'watch' });
	const views = new DashboardViews(team);
	let v = await views.view('Ada');
	const p = byId(v).approvals;
	assert.equal(p.error, undefined);
	assert.deepEqual([p.status, p.badge, v.status, v.because], ['watch', 2, 'watch', ['approvals']]);
	assert.equal(p.props.items[0].tag, 'Pull request · #1');
	assert.equal('note' in p.props.items[0], false);
	assert.deepEqual([p.props.items[1].title, p.props.items[1].url, p.props.items[1].note], ['Trap', undefined, 'restart']);

	await team.write(`${DATA}/approvals.json`, { items: [], count: 0, status: 'ok' });
	v = await views.view('Ada');
	const none = byId(v).approvals;
	assert.deepEqual([none.status, none.badge, none.props.items, none.props.empty, v.status], ['ok', null, [], 'Nothing waiting', 'ok']);
});

test('one bad panel never costs the others', async (t) => {
	const team = await makeTeam(t);
	await team.dash('panels/ok.json', { type: 'markdown', text: 'fine' });
	await team.dash('panels/broken.json', '{');
	await team.dash('panels/wrong.json', { type: 'meter', items: { $feed: 'data', path: 'rows' } });
	await team.dash('panels/nofeed.json', { type: 'list', feed: 'nope' });
	await team.dash('panels/nocomp.json', { type: 'custom:nope' });
	await team.dash('panels/badtitle.json', { type: 'custom:nope', title: { $feed: 'data', path: 'rows' } });
	await team.write(`${DATA}/data.json`, { rows: [{ label: 'x', value: 'NaN' }] });
	await team.dash('dashboard.json', { layout: [{ panels: ['ok', 'gone'] }] });
	const p = byId(await new DashboardViews(team).view('Ada'));
	assert.equal(p.ok.props.text, 'fine');
	assert.match(p.gone.error, /no panels\/gone\.json/);
	assert.match(p.broken.error, /not valid JSON/);
	assert.match(p.wrong.error, /items\[0\]\.value must be a number/);
	assert.match(p.nofeed.error, /"nope" has no data yet/);
	assert.match(p.nocomp.error, /no components\/nope\.html/);
	assert.match(p.badtitle.error, /title must be text/);
});

test('a page never waits for a slow feed, and says what is pending', async (t) => {
	const team = await makeTeam(t);
	await team.dash('dashboard.json', { status: { $worst: ['slow'] } });
	await team.dash('panels/s.json', { type: 'stats', feed: 'slow' });
	await team.dash('feeds/slow.sh', `sleep 0.4; echo '{"items":[{"label":"a","value":1}],"status":"trouble"}'`);
	const views = new DashboardViews(team);
	const started = Date.now();
	const first = await views.view('Ada');
	assert.ok(Date.now() - started < 300);
	assert.deepEqual([first.pending, first.checking, first.status, byId(first).s.error, byId(first).s.props], [true, true, null, null, null]);
	const done = await settled(views);
	assert.deepEqual([done.status, byId(done).s.props.items[0].value, byId(done).s.status], ['trouble', 1, 'trouble']);
});

test('only the feeds in use run', async (t) => {
	const team = await makeTeam(t);
	const ran = join(team.repoRoot, 'ran');
	await team.dash('dashboard.json', { headline: { $feed: 'head', path: 'text' } });
	await team.dash('panels/s.json', { type: 'list', feed: 'panel' });
	for (const name of ['head', 'panel', 'unused']) {
		await team.dash(`feeds/${name}.sh`, `echo ${name} >> ${ran}; echo '{"text":"hello","items":[]}'`);
	}
	const { readFile } = await import('node:fs/promises');
	const views = new DashboardViews(team);
	await views.overview();
	await views.runner.settle('Ada', 'head');
	assert.equal((await views.overview())[0].headline, 'hello');
	assert.equal(await readFile(ran, 'utf-8'), 'head\n');
	await settled(views);
	assert.equal(await readFile(ran, 'utf-8'), 'head\npanel\n');
});

test('freshness: a week for what is written, three refreshes for a feed', async (t) => {
	const team = await makeTeam(t);
	const old = await team.dash('panels/old.json', { type: 'markdown', text: 'x' });
	await team.dash('panels/new.json', { type: 'markdown', text: 'x' });
	const live = await team.dash('panels/live.json', { type: 'list', feed: 'd' });
	const data = await team.write(`${DATA}/d.json`, []);
	const long = new Date(Date.now() - WRITTEN_STALE_MS - 60_000);
	await utimes(old, long, long);
	await utimes(live, long, long);
	const views = new DashboardViews(team);
	let p = byId(await views.view('Ada'));
	assert.deepEqual([p.old.stale, p.new.stale, p.live.stale], [true, false, false]);
	const late = new Date(Date.now() - 16 * 60_000);
	await utimes(data, late, late);
	p = byId(await views.view('Ada'));
	assert.deepEqual([p.live.stale, p.live.asOf], [true, late.toISOString()]);
});

test('a custom panel gets its props, its feeds and nothing else', async (t) => {
	const team = await makeTeam(t);
	await team.dash('components/gauge.html', '<b></b>');
	await team.dash('panels/g.json', { type: 'custom:gauge', title: 'G', feeds: ['d'], height: 90, props: { a: 1 }, n: { $feed: 'd', path: 'n' } });
	await team.write(`${DATA}/d.json`, { n: 4 });
	await team.write(`${DATA}/other.json`, { secret: 1 });
	const { g } = byId(await new DashboardViews(team).view('Ada'));
	assert.deepEqual([g.component.name, g.height, g.props, g.feeds], ['gauge', 90, { props: { a: 1 }, n: 4 }, { d: { n: 4 } }]);
});

test('the overview skips members without one and survives a broken one', async (t) => {
	const team = await makeTeam(t, ['Ada', 'Bob', 'Cat', 'not a name']);
	await team.dash('dashboard.json', { headline: 'Good', status: 'ok' });
	await team.write('members/Cat/dashboard/dashboard.json', '{');
	await symlink(team.repoRoot, join(team.teamDir, 'members/Bob/dashboard'));
	await writeFile(join(team.teamDir, 'members/stray.txt'), '');
	const rows = await new DashboardViews(team).overview();
	assert.deepEqual(rows.map((r) => [r.member, r.headline, Boolean(r.error)]), [['Ada', 'Good', false], ['Cat', null, true]]);
	assert.deepEqual(await new DashboardViews(team).view('not a name').catch((e) => e.status), 400);
	assert.deepEqual(await new DashboardViews(await makeTeam(t, ['Bob'])).view('Bob'), { member: 'Bob', exists: false });
});
