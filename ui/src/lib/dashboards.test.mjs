import assert from 'node:assert/strict';
import { test } from 'node:test';
import { countdown } from './dashboards.ts';

test('a countdown gives its two largest units', () => {
	const [m, h, d] = [60_000, 3_600_000, 86_400_000];
	assert.equal(countdown(3 * d + 15 * h + 20 * m), '3d 15h');
	assert.equal(countdown(3 * d + 20 * m), '3d');
	assert.equal(countdown(15 * h + 20 * m), '15h 20m');
	assert.equal(countdown(2 * h), '2h');
	assert.equal(countdown(20 * m), '20m');
	assert.equal(countdown(5_000), '1m');
	assert.equal(countdown(d - 1), '1d');
});
