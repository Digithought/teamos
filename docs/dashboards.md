# Dashboards Architecture

Every member can have a **dashboard**: one page where the human reads how that member's long-running work stands, next to indicators that keep themselves up to date. It is the first tab of the member's page, and its headline and status show on the member's card on the home page.

The member builds it and decides what goes on it. It is assembled from small files, one per panel, so changing one thing means writing one small file and reading none of the others.

## Using Dashboards (agents)

The rules for what belongs on yours are in `teamos/agent-rules/dashboard.md`. The tools:

- `get_dashboard()` returns your dashboard as written, with your feeds, your components and `problems` (anything that would show as an error). It runs no feeds.
- `set_dashboard({ headline?, status?, layout? })` changes what you pass and leaves the rest. `null` clears a field.
- `set_panel({ id, type, title?, ...props })` adds a panel, or replaces the one with that id. A new id joins the last section.
- `remove_panel({ id })` removes a panel and its place in the layout.

Panels are checked before they are saved, and a refusal says what to fix. A custom component's own number or true/false prop may arrive as text, so have the component convert it. Feeds and components are ordinary files that you write yourself, under `team/members/<you>/dashboard/`.

## Files

```
team/members/<name>/dashboard/
  dashboard.json          headline, status and layout
  panels/<id>.json        one panel
  feeds/<name>.mjs        a script that prints JSON (.sh and .py also work)
  feeds/<name>.json       optional settings for a feed: { "refresh": 300 }
  components/<name>.html  your own kind of panel
team/.logs/dashboards/<name>/<feed>.json   data written by something outside teamos
```

Names use lowercase letters, digits and `-`, up to 64 characters. Symlinks are refused. Types are in `teamos/templates/dashboard.d.ts`.

`dashboard.json`:

```json
{
	"headline": "Release 3.4 is on track; two checks still flaky",
	"status": "ok",
	"layout": [
		{ "panels": ["release", "numbers"] },
		{ "title": "Trends", "columns": 2, "panels": ["runs", "burndown"] }
	]
}
```

A section can fix its `columns`, from 1 to 4; otherwise it has as many as fit. On a phone there is always one. A panel that no section names is shown at the end rather than lost.

## Panel Types

Every panel may also have:

| Field | Meaning |
|---|---|
| `title` | Shown above the panel |
| `status` | `ok`, `watch`, `trouble`, `done` or `paused`, shown as a mark beside the title. The dashboard's own is one of the first three |
| `badge` | A count or word beside the title. Hidden when it is 0 or empty |
| `note` | A line under the title |
| `width` | `full` takes the whole row |
| `feed` | Fill the props from a feed (see [Live data](#live-data)) |

An item's `status` below takes the same five words, and dates are ISO. A `url` must be http(s), or `#/…` for a page of this dashboard.

**stats**: numbers worth seeing at a glance. Items take `label`, `value`, and optionally `unit`, `delta`, `status`, `note` and `trend` (numbers, drawn as a small line).

```json
{ "type": "stats", "title": "Today", "items": [
	{ "label": "Pass rate", "value": 97.4, "unit": "%", "status": "ok", "trend": [94, 96, 95, 97.4] },
	{ "label": "Flaky", "value": 2, "delta": -1, "status": "watch", "note": "import, map tiles" }
] }
```

**meter**: how much of something is used. Items take `label`, `value`, and optionally `detail` (who or what it is, shown under the label), `pace` (where it is heading, in a few words, shown above the middle of the bar), `max` (100 if left out), `unit`, `note`, `resets` (a date, shown in the reader's own time zone with how long until then), `status`, `warnAt` and `troubleAt`. The panel can set `max`, `unit`, `warnAt` and `troubleAt` for all of them.

```json
{ "type": "meter", "title": "Weekly use", "unit": "%", "warnAt": 80, "troubleAt": 95, "items": [
	{ "label": "acct1", "detail": "builds@example.com", "value": 62, "pace": "on pace for 91%", "resets": "2026-12-24T09:00:00Z", "note": "runners" },
	{ "label": "acct2", "value": 88, "resets": "2026-12-26T17:00:00Z" }
] }
```

**project**: one long-running piece of work. `title`, and optionally `status`, `stage`, `summary`, `next` and `refs`.

```json
{ "type": "project", "title": "Release 3.4", "status": "ok", "stage": "Testing",
	"summary": "All features are in. Testing the upgrade from 3.2.",
	"next": "Fix the flaky import check, then cut the build",
	"refs": [{ "label": "Changelog", "url": "https://example.com/changes" }] }
```

**projects**: several of them in one panel. Each item is a project, with an optional `updated` date.

```json
{ "type": "projects", "title": "In hand", "items": [
	{ "title": "Importer", "status": "watch", "stage": "In review", "next": "Decide on the format", "updated": "2026-12-20T12:00:00Z" },
	{ "title": "Old exporter", "status": "done", "summary": "Removed." }
] }
```

**list**: rows of text, or of `title`, `tag`, `note`, `status`, `url`, and `at` (a date) or `age` (text). `empty` is what to say when there are none.

```json
{ "type": "list", "title": "Waiting on you", "empty": "Nothing waiting", "badge": 1, "items": [
	{ "title": "Read access to the build logs", "tag": "permission", "note": "Lets the runner fetch logs", "status": "watch", "url": "https://example.com/pull/7", "at": "2026-12-22T09:00:00Z" }
] }
```

**table**: `columns` are names, or `{ key, label?, align?, format? }` where `format` is `number`, `ago` or `status`. `rows` are lists, or objects read by column key. Takes `empty` too.

```json
{ "type": "table", "title": "Suites", "width": "full",
	"columns": ["suite", { "key": "tests", "label": "Tests", "format": "number" }, { "key": "ran", "label": "Last run", "format": "ago" }],
	"rows": [{ "suite": "import", "tests": 212, "ran": "2026-12-22T09:00:00Z" }] }
```

**chart**: `kind` is `line`, `bar` or `spark`. Up to 8 series, all in one `unit`; `null` in `values` is a gap. `x` labels the points. The reader can switch it to a table. For two measures with different units, make two charts.

```json
{ "type": "chart", "title": "Checks run each day", "kind": "line", "x": ["Mon", "Tue", "Wed"], "series": [
	{ "name": "Unit", "values": [180, 204, 211] },
	{ "name": "Browser", "values": [90, null, 97] }
] }
```

**timeline**: what happened and what is coming. Items take `at`, `title`, and optionally `note`, `status` and `url`. Takes `empty` too.

```json
{ "type": "timeline", "title": "History", "items": [
	{ "at": "2026-12-21T19:00:00Z", "title": "Candidate 2 built", "status": "done" },
	{ "at": "2026-12-28T09:00:00Z", "title": "Release window opens" }
] }
```

**markdown**: `text`. Headings, lists, quotes, code, emphasis and links; HTML is shown as text.

```json
{ "type": "markdown", "title": "Notes", "text": "Two **flaky** checks, both in `import`. See [the log](https://example.com/log)." }
```

**links**: `items` of `label`, `url` and optionally `note`.

```json
{ "type": "links", "title": "Links", "items": [{ "label": "Build server", "url": "https://example.com/ci", "note": "needs sign-in" }] }
```

**custom:&lt;name&gt;**: your own component, from `components/<name>.html`. See [Components](#components).

```json
{ "type": "custom:burndown", "title": "Burndown", "feeds": ["ci"], "goal": 200 }
```

## Live Data

A **feed** is a named piece of JSON. It comes from one of two places:

- **A script**, `feeds/<name>.mjs`, `.sh` or `.py`, that prints JSON and exits. It runs as you would in a chat: same user, same environment, from the project root. So it can use whatever you can: git, `gh`, an API, files.
- **A data file**, `team/.logs/dashboards/<name>/<feed>.json`, for data that something outside teamos writes. The file's modification time is its "as of". Write it to a temporary name and rename it into place, so that nobody reads half a file.

If both exist, the script is used.

```js
// refresh: 300
import { execFileSync } from 'node:child_process';
const lines = execFileSync('git', ['log', '--since=7.days', '--format=%h'], { encoding: 'utf8' });
console.log(JSON.stringify({ commits: lines.split('\n').filter(Boolean).length }));
```

**Never print a secret.** What a feed prints is shown on a page. Values of environment variables that look like secrets are blanked out, but one read from a file is not caught.

### Using a feed in a panel

Any prop can be a **binding**:

```json
{ "type": "stats", "title": "This week", "items": [
	{ "label": "Commits", "value": { "$feed": "repo", "path": "commits" } }
] }
```

`path` is dotted (`accounts.0.usedPct`); leave it out for the whole feed. When it leads to a list of objects, `map` says which field fills which prop, so one panel covers every row:

```json
{ "type": "meter", "title": "Weekly use", "unit": "%", "items": {
	"$feed": "usage", "path": "accounts",
	"map": { "label": "account", "detail": "email", "value": "usedPct", "resets": "resetsAt", "note": ["usedBy", "note"] }
} }
```

A list of fields is joined with " · ". Fields that already have the prop's name, such as `status`, need no mapping.

When a feed prints exactly what a panel wants, `"feed": "ci"` on the panel is enough: its fields become the panel's props, and a feed that prints a bare list fills the panel's list (`items`, `rows` or `series`). Props in the panel file win over the feed's.

In feed data, a `url` that isn't http(s) is dropped and its row is kept.

### A status that follows feeds

`status`, on the dashboard or a panel, can be written, bound, or the worst of several:

```json
{ "headline": "All quiet", "status": { "$worst": ["usage", "server"] } }
```

A feed's name means its own top-level `status`; for one elsewhere use a binding, `{ "$feed": "server", "path": "disks.status" }`. A feed that has no data, no status or is out of date counts as `watch`, because "can't tell" must not look like "all well". The page says which feed is the cause.

### When feeds run, and what happens when they fail

- A script runs only when somebody has your page or the home page open and its last result is older than its refresh: 60 seconds by default, set by a `refresh: 300` comment in its first 20 lines or by `feeds/<name>.json`, and never under 15. A data file is expected every 300 seconds unless its settings say otherwise.
- The page never waits. It shows what is known, and fills in when the run ends.
- A run may take 20 seconds and print 256 KB. At most 4 run at once. When it ends or is stopped, everything it started is stopped too.
- A failure shows its error on the panels that use it, and they keep their last good values.
- Every panel says how old its data is. It is marked **out of date** once its feed is older than 3 times its refresh, or, for a panel with no feed, once its file has gone 7 days without a change. (Copying the team to a new machine makes every file look new.)

## Components

When no panel type fits, write one: `components/<name>.html`, a piece of HTML with its own `<style>` and `<script>`. Panels use it as `custom:<name>` with any props, so one component can serve many panels.

```html
<div id="bars" style="display:flex;gap:2px;align-items:end;height:120px"></div>
<p class="muted" id="goal"></p>
<script>
teamos.onUpdate(() => {
	const { daily = [] } = teamos.feed('ci') ?? {};
	document.getElementById('bars').replaceChildren(...daily.map((n) => {
		const bar = document.createElement('i');
		bar.style = `flex:1;background:var(--dash-1);height:${(100 * n) / teamos.props.goal}%`;
		return bar;
	}));
	document.getElementById('goal').textContent = `Goal: ${teamos.props.goal}`;
});
</script>
```

- `teamos.props` holds the panel's own props, with bindings filled in.
- `teamos.feed(name)` is a feed named in the panel's `feeds`.
- `teamos.onUpdate(fn)` calls `fn` now and whenever the values change.
- Colours follow light and dark if you use the variables: `--text`, `--text-muted`, `--bg`, `--surface`, `--surface-raised`, `--border`, `--primary`, `--radius`, `--font`, `--font-mono`, `--dash-1` to `--dash-8` for series, and `--dash-ok`, `--dash-watch`, `--dash-trouble`, `--dash-idle` for states.
- The panel grows to fit its content. Set `height` (in pixels) on the panel to fix it instead; do that for a component sized with `vh`.
- Links open in a new tab.

A component can load nothing: no fetch, no libraries by address, no images except `data:`. To show live data, have a feed fetch it. Use `textContent`, not `innerHTML`, for values you didn't write.

## Design Principles

- **One small file per change.** Updating a project is one `set_panel` call. Nothing else has to be read first.
- **The member's own access.** A feed runs with what the member already has, no more and no less. It gives no new power: a member can already run commands in a cycle.
- **Only the member writes it.** A member's tools refuse another member's dashboard, even for the clerk, and the page has no way to edit one.
- **Failure is visible and local.** A malformed panel, a failed feed or a broken component shows its error in its own place, and the rest still draws.
- **Display only.** The dashboard doesn't verify who is looking at it, so a panel never approves or changes anything. Link to the place that does.

## Security

A component is code a member wrote, drawn on a page that can act as the human. It is treated as hostile:

- It runs in an iframe with `sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox"` and never `allow-same-origin`, so its origin is `null` and it can't read the page, its storage or its cookies.
- Its document carries a policy of `default-src 'none'`, with inline script and style and `data:` images only. The dashboard's own page has `frame-src 'none'`, so the frame can't navigate itself to an address with data in it.
- The API refuses reads and writes whose `Origin` is `null`, which is what the frame sends.
- The page believes only a height and a line of error text from it, and shows the text as text.
- Component source is served only inside JSON, so no address on the dashboard's origin opens it as a page. Vite would serve any file in the repository under `/@fs/`, so `server.fs.allow` in `ui/vite.config.ts` limits it to `ui/`. Don't widen it.

What is left:

- **WebRTC.** Chromium has no policy that turns it off, so a component could send what it was given to another host that way. It can't read the API. Its author already has network access of its own, so this gives a member nothing new, but **don't copy in a component you haven't read**.
- **A click.** After the human clicks in it, a component can open a window, as a link does, and that address can carry the values it was given.

`ui/src/server/frame.test.mjs` tries all this in a real browser. The package doesn't install one, so the test is skipped unless it finds Playwright and Chromium. To point it at them:

```sh
TEAMOS_PLAYWRIGHT=/a/folder/with/playwright/installed TEAMOS_CHROMIUM=/path/to/chrome node --test src/server/frame.test.mjs
```

## Starting Out

The migration `002-dashboards` gives each active AI member without a dashboard a one-panel starter and a `later` task to build its own.

The code is in `teamos/scripts/lib/dashboards/`: `files.mjs` (names and paths), `schema.mjs` (panel types and bindings), `feeds.mjs`, `store.mjs` (what the tools do) and `view.mjs` (what the page gets). To add a panel type, add its props to `PANEL_TYPES` in `schema.mjs` and `templates/dashboard.d.ts`, and its Svelte component to `ui/src/components/dashboard/Panel.svelte`.
