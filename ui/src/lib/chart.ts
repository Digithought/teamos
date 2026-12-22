/** The arithmetic behind a chart: round axis steps and x labels that fit. */

import type { Scalar } from './dashboards.js';

/** Round numbers covering `min` to `max`, about `count` of them. */
export function niceTicks(min: number, max: number, count = 4): number[] {
	if (min === max) {
		const pad = Math.abs(min) || 1;
		return min >= 0 ? niceTicks(0, max + (max === 0 ? 1 : 0) || pad, count) : niceTicks(min, 0, count);
	}
	const raw = (max - min) / count;
	const power = 10 ** Math.floor(Math.log10(raw));
	const step = ([1, 2, 2.5, 5, 10].find((m) => m * power >= raw * (1 - 1e-9)) ?? 10) * power;
	const first = Math.floor(min / step + 1e-9);
	const last = Math.ceil(max / step - 1e-9);
	// Multiplying from integers keeps 0.1 + 0.2 off the axis.
	return Array.from({ length: last - first + 1 }, (_, i) => Number(((first + i) * step).toPrecision(12)));
}

/** What the y axis has to cover. Bars are measured from zero; a line only when zero is near its range. */
export function yDomain(values: number[], fromZero: boolean): [number, number] {
	// Not Math.min(...values): eight series of a thousand is a lot of arguments.
	let min = Number.POSITIVE_INFINITY;
	let max = Number.NEGATIVE_INFINITY;
	for (const v of values) {
		if (v < min) min = v;
		if (v > max) max = v;
	}
	if (min > max) return [0, 1];
	if (min > 0 && (fromZero || min < max / 2)) min = 0;
	if (max < 0 && (fromZero || max > min / 2)) max = 0;
	return [min, max];
}

/** Index of the last value that isn't a gap, or -1. */
export function lastKnown(values: unknown[]): number {
	let i = values.length - 1;
	while (i >= 0 && values[i] === null) i--;
	return i;
}

export function tickText(value: number): string {
	return Math.abs(value) >= 10_000
		? value.toLocaleString(undefined, { notation: 'compact', maximumFractionDigits: 1 })
		: value.toLocaleString(undefined, { maximumFractionDigits: 4 });
}

const DAY = /^\d{4}-\d\d-\d\d$/;
const MOMENT = /^\d{4}-\d\d-\d\dT\d\d:\d\d/;

/** ISO dates and times as a person would write them; anything else as it came. */
export function xLabels(x: Scalar[]): string[] {
	const isDay = x.every((v) => typeof v === 'string' && DAY.test(v));
	const isMoment = x.every((v) => typeof v === 'string' && MOMENT.test(v));
	const times = x.map((v) => Date.parse(String(v)));
	if (x.length === 0 || !(isDay || isMoment) || times.some(Number.isNaN)) return x.map(String);
	const short = isMoment && Math.max(...times) - Math.min(...times) < 36 * 3600_000;
	const format = new Intl.DateTimeFormat(
		undefined,
		// A bare day is that day everywhere, so it isn't moved into the reader's zone.
		short ? { hour: 'numeric', minute: '2-digit' } : { month: 'short', day: 'numeric', ...(isDay && { timeZone: 'UTC' }) },
	);
	return times.map((t) => format.format(t));
}
