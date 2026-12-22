/**
 * The page a custom component runs in.
 *
 * A component is code its member wrote, so it runs where it can do nothing but
 * draw: a sandboxed frame without `allow-same-origin`, which gives it an
 * origin of its own that the API refuses, under a policy that lets it load
 * nothing. Its values are handed to it; it asks for none.
 *
 *   page to frame   { props, feeds } when they change, { theme } when the mode does,
 *                   { width } when the frame's own does
 *   frame to page   { ready }, { height }, { error }
 *
 * Each side listens only to the other's window.
 */

export const SANDBOX = 'allow-scripts allow-popups allow-popups-to-escape-sandbox';

const POLICY = [
	"default-src 'none'",
	"script-src 'unsafe-inline'",
	"style-src 'unsafe-inline'",
	'img-src data:',
	"form-action 'none'",
	"base-uri 'none'",
].join('; ');

export interface FrameData {
	props: unknown;
	feeds: unknown;
}

/** App tokens a component may use, under the names it sees. */
const TOKENS = [
	...['bg', 'surface', 'surface-raised', 'text', 'text-muted', 'border', 'primary', 'radius', 'font', 'font-mono'],
	...['dash-1', 'dash-2', 'dash-3', 'dash-4', 'dash-5', 'dash-6', 'dash-7', 'dash-8'],
	...['dash-ok', 'dash-watch', 'dash-trouble', 'dash-idle'],
];

/** The page's colours as they are now, for the frame, which can't see them. */
export function themeCss(): string {
	const style = getComputedStyle(document.documentElement);
	return `:root{${TOKENS.map((t) => `--${t}:${style.getPropertyValue(`--${t}`).trim()}`).join(';')}}`;
}

const BASE_CSS = `
*,*::before,*::after{box-sizing:border-box}
body{margin:0;font:14px/1.5 var(--font);color:var(--text);overflow-wrap:break-word}
h1,h2,h3,h4{font-size:1em;font-weight:650;margin:0 0 .4em}
p,ul,ol,table,pre{margin:0 0 .6em}
ul,ol{padding-left:1.3em}
body>:last-child{margin-bottom:0}
a{color:var(--primary)}
table{border-collapse:collapse;width:100%}
th,td{text-align:left;padding:.35em .8em .35em 0;border-bottom:1px solid var(--border)}
th,.muted{color:var(--text-muted)}
th{font-size:.85em;font-weight:600}
code,pre{font-family:var(--font-mono);font-size:.9em}
button{font:inherit;color:inherit;background:var(--surface-raised);border:1px solid var(--border);border-radius:var(--radius);padding:.3em .8em;cursor:pointer}
svg text{fill:var(--text-muted)}
`;

/** Runs in the frame before the component. */
function bridge(first: FrameData) {
	const page = window.parent;
	const send = page.postMessage.bind(page);
	const post = (message: object) => send(message, '*');
	const watchers: ((teamos: object) => void)[] = [];
	let data = first;

	const report = (what: unknown) => post({ error: String((what as Error)?.message ?? what).slice(0, 500) });
	const tell = (fn: (teamos: object) => void) => {
		try {
			fn(teamos);
		} catch (err) {
			report(err);
		}
	};
	const teamos = Object.freeze({
		get props() {
			return data.props;
		},
		feed: (name: string) => (data.feeds as Record<string, unknown>)[name],
		onUpdate(fn: (teamos: object) => void) {
			watchers.push(fn);
			tell(fn);
		},
	});
	Object.defineProperty(window, 'teamos', { value: teamos });

	const measure = () => {
		// Before it's laid out the frame has no width, and its height means nothing.
		if (innerWidth > 0) post({ height: Math.ceil(document.documentElement.getBoundingClientRect().height) });
	};
	/**
	 * Measure once the frame has the width the page gave it. A browser stops
	 * drawing a frame that's off screen, and with it resize events and
	 * observers, so a frame below the fold would otherwise keep whatever height
	 * it first had. Messages and timers still run.
	 */
	const fit = (width: number, tries: number) => {
		if (Math.abs(innerWidth - width) <= 1 || tries === 0) measure();
		else setTimeout(fit, 50, width, tries - 1);
	};

	addEventListener('message', (e) => {
		if (e.source !== page) return;
		if (typeof e.data.theme === 'string') (document.getElementById('teamos-theme') as HTMLElement).textContent = e.data.theme;
		if (e.data.props) {
			data = e.data;
			watchers.forEach(tell);
			measure();
		}
		if (typeof e.data.width === 'number') fit(e.data.width, 40);
	});
	addEventListener('error', (e) => report(e.message));
	addEventListener('unhandledrejection', (e) => report(e.reason));
	document.addEventListener('securitypolicyviolation', (e) =>
		report(`blocked ${e.blockedURI || 'a request'}: a component can't load anything from outside itself`),
	);
	addEventListener('DOMContentLoaded', () => {
		new ResizeObserver(measure).observe(document.documentElement);
		measure();
		post({ ready: true });
	});
}

/** JSON that can't end the script element it sits in. */
const inScript = (value: unknown) => JSON.stringify(value ?? null).replace(/</g, '\\u003c');

/** The whole document. The policy comes first, so it covers everything after it. */
export function frameDocument(component: string, data: FrameData, theme: string): string {
	return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${POLICY}">
<meta name="referrer" content="no-referrer"><meta http-equiv="x-dns-prefetch-control" content="off">
<base target="_blank">
<style>${BASE_CSS}</style><style id="teamos-theme">${theme}</style>
<script>(${bridge})(${inScript(data)})</script>
</head><body>${component}</body></html>`;
}
