import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MAX_SUBJECT, notifyUrgent, RATE_LIMIT } from './push.mjs';

const SECRET = 'https://ntfy.example/topic-s3cr3t-do-not-log';

async function withDir(fn) {
	const dir = await mkdtemp(join(tmpdir(), 'teamos-push-'));
	try {
		await fn(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

function fakeFetch() {
	const calls = [];
	const fn = async (url, init) => {
		calls.push({ url, ...init });
		return { ok: true, status: 200 };
	};
	fn.calls = calls;
	return fn;
}

const urgent = (extra = {}) => ({
	id: 'm1',
	from: 'Cy',
	to: ['Nate'],
	subject: 'Production is down: approve the rollback?',
	ask: 'decide',
	urgent: true,
	body: 'The body has details that must never reach the phone.',
	...extra,
});

async function setup(dir) {
	const urlFile = join(dir, 'push-url');
	await writeFile(urlFile, `${SECRET}\n`, 'utf-8');
	return { TEAMOS_PUSH_URL_FILE: urlFile, TEAMOS_DASHBOARD_URL: 'http://100.87.107.51:3005/' };
}

test('an urgent decide to Nate is pushed once: subject only, with a link to Needs you', async () => {
	await withDir(async (dir) => {
		const env = await setup(dir);
		const fetchImpl = fakeFetch();
		assert.equal(await notifyUrgent(dir, urgent(), { env, fetchImpl }), 'sent');
		assert.equal(fetchImpl.calls.length, 1);
		const [call] = fetchImpl.calls;
		assert.equal(call.url, SECRET);
		assert.equal(call.method, 'POST');
		assert.equal(call.body, 'Production is down: approve the rollback?');
		assert.equal(call.headers.Click, 'http://100.87.107.51:3005/#/needs');

		const log = await readFile(join(dir, '.logs', 'push.log'), 'utf-8');
		assert.match(log, /sent m1/);
		assert.doesNotMatch(log, /s3cr3t|ntfy/);
	});
});

test('a long subject is cut to one line of at most 120 characters', async () => {
	await withDir(async (dir) => {
		const env = await setup(dir);
		const fetchImpl = fakeFetch();
		await notifyUrgent(dir, urgent({ subject: `line one\nline two ${'x'.repeat(200)}` }), { env, fetchImpl });
		const body = fetchImpl.calls[0].body;
		assert.equal(body.length, MAX_SUBJECT);
		assert.ok(body.startsWith('line one line two'));
		assert.ok(body.endsWith('…'));
	});
});

test('only an urgent decide to the push member is pushed', async () => {
	await withDir(async (dir) => {
		const env = await setup(dir);
		const fetchImpl = fakeFetch();
		assert.equal(await notifyUrgent(dir, urgent({ urgent: undefined }), { env, fetchImpl }), 'skipped');
		assert.equal(await notifyUrgent(dir, urgent({ ask: 'fyi' }), { env, fetchImpl }), 'skipped');
		assert.equal(await notifyUrgent(dir, urgent({ to: ['Admin'] }), { env, fetchImpl }), 'skipped');
		assert.equal(await notifyUrgent(dir, urgent({ to: ['Cy'], cc: ['Nate'] }), { env, fetchImpl }), 'sent');
		assert.equal(fetchImpl.calls.length, 1);
	});
});

test(`at most ${RATE_LIMIT} pushes an hour; the excess is logged, not sent`, async () => {
	await withDir(async (dir) => {
		const env = await setup(dir);
		const fetchImpl = fakeFetch();
		const t0 = Date.parse('2026-12-15T12:00:00Z');
		for (let i = 0; i < RATE_LIMIT; i++) {
			assert.equal(await notifyUrgent(dir, urgent({ id: `m${i}` }), { env, fetchImpl, now: t0 + i * 60_000 }), 'sent');
		}
		assert.equal(await notifyUrgent(dir, urgent({ id: 'over' }), { env, fetchImpl, now: t0 + 30 * 60_000 }), 'rate-limited');
		assert.equal(fetchImpl.calls.length, RATE_LIMIT);
		assert.match(await readFile(join(dir, '.logs', 'push.log'), 'utf-8'), /rate-limited \(6 in the last hour\) over/);
		// An hour after the first, there is room again.
		assert.equal(await notifyUrgent(dir, urgent({ id: 'later' }), { env, fetchImpl, now: t0 + 61 * 60_000 }), 'sent');
	});
});

test('a missing URL file is logged once and the push skipped', async () => {
	await withDir(async (dir) => {
		const env = { TEAMOS_PUSH_URL_FILE: join(dir, 'nope') };
		const fetchImpl = fakeFetch();
		assert.equal(await notifyUrgent(dir, urgent({ id: 'a' }), { env, fetchImpl }), 'unconfigured');
		assert.equal(await notifyUrgent(dir, urgent({ id: 'b' }), { env, fetchImpl }), 'unconfigured');
		assert.equal(fetchImpl.calls.length, 0);
		const lines = (await readFile(join(dir, '.logs', 'push.log'), 'utf-8')).trim().split('\n');
		assert.equal(lines.length, 1);
		assert.match(lines[0], /unconfigured .* a$/);
	});
});

test('a failed request is logged by code only, never with the URL', async () => {
	await withDir(async (dir) => {
		const env = await setup(dir);
		const fetchImpl = async () => {
			throw Object.assign(new TypeError(`fetch failed for ${SECRET}`), { cause: { code: 'ENOTFOUND' } });
		};
		assert.equal(await notifyUrgent(dir, urgent(), { env, fetchImpl }), 'failed');
		const log = await readFile(join(dir, '.logs', 'push.log'), 'utf-8');
		assert.match(log, /failed \(ENOTFOUND\) m1/);
		assert.doesNotMatch(log, /s3cr3t|ntfy/);
	});
});
