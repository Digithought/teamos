import assert from 'node:assert/strict';
import { test } from 'node:test';
import { niceTicks, xLabels, yDomain } from './chart.ts';

test('axis steps are round and cover the data', () => {
	assert.deepEqual(niceTicks(0, 87), [0, 25, 50, 75, 100]);
	assert.deepEqual(niceTicks(0, 0.4), [0, 0.1, 0.2, 0.3, 0.4]);
	assert.deepEqual(niceTicks(-5, 5), [-5, -2.5, 0, 2.5, 5]);
	for (const [min, max] of [[0, 0], [7, 7], [-3, -3], [1e9, 1.2e9], [0.001, 0.002]]) {
		const ticks = niceTicks(min, max);
		assert.ok(ticks.length >= 2 && ticks.length <= 8, `${min}..${max}: ${ticks}`);
		assert.ok(ticks[0] <= min && ticks.at(-1) >= max, `${min}..${max}: ${ticks}`);
	}
});

test('bars start at zero; a line far from zero does not', () => {
	assert.deepEqual(yDomain([90, 100], true), [0, 100]);
	assert.deepEqual(yDomain([90, 100], false), [90, 100]);
	assert.deepEqual(yDomain([10, 100], false), [0, 100]);
	assert.deepEqual(yDomain([-90, -100], true), [-100, 0]);
	assert.deepEqual(yDomain([], true), [0, 1]);
});

test('dates read as dates and everything else is left alone', () => {
	assert.deepEqual(xLabels(['a', 2]), ['a', '2']);
	assert.deepEqual(xLabels(['2026-13-45', '2026-12-01']), ['2026-13-45', '2026-12-01']);
	const [first] = xLabels(['2026-12-01', '2026-12-02']);
	assert.match(first, /1/);
	assert.doesNotMatch(first, /2026/);
});
