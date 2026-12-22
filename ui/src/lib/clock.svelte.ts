/** The time, moving every 15 seconds, so "3 min ago" keeps up without a reload. */
class Clock {
	now = $state(Date.now());
	constructor() {
		setInterval(() => {
			if (!document.hidden) this.now = Date.now();
		}, 15_000);
	}
	/** Catch up with a value stamped by the server a moment ago. */
	sync() {
		this.now = Date.now();
	}
}

export const clock = new Clock();
