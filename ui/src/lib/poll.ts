/**
 * Call `load` now and again after the milliseconds it resolves to, for as long
 * as the page is on screen; null ends it. Coming back to the page loads at
 * once. A load that throws is tried again in half a minute. Returns a stop.
 */
export function pollWhileVisible(load: () => Promise<number | null>): () => void {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let running = false;
	let done = false;

	async function tick() {
		clearTimeout(timer);
		if (done || running || document.hidden) return;
		running = true;
		const wait = await load().catch(() => 30_000);
		running = false;
		if (wait === null) stop();
		else if (!done) timer = setTimeout(tick, wait);
	}
	function stop() {
		done = true;
		clearTimeout(timer);
		document.removeEventListener('visibilitychange', tick);
	}

	document.addEventListener('visibilitychange', tick);
	tick();
	return stop;
}
