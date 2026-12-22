# Design contract: assigned tasks, dashboards, "chat about this"

Working contract for the build (2026-12-22). When the work lands, the lasting parts move to
`docs/tasks.md`, `docs/dashboards.md`, `docs/messages.md` and `docs/chat.md`, and this file is deleted.

**The rule members follow:** need something from someone → a task on their list. How things stand → your
dashboard. Discussion or FYI → a message.

## Shared rules

- One implementation per operation: MCP tools, REST routes and the CLI all call the same adapter in
  `scripts/lib/`. The UI never writes a whole list back.
- New fields are optional, so an old file still loads. Everything works before migration has run.
- Tests: `node --test` files beside the code, as now. `npm run check` and `npm run build` in `ui/` stay clean.
- Svelte 5 runes, tabs, and the existing visual style. Usable at phone width (the human often reads on a phone).

## Track A: assigned tasks, migration framework, chat about this

### Todo item: new optional fields
`from` (who asked), `createdAt`, `messageId` (linked message), `default`, `defaultBy`, `urgent`.
`from` is set by the adapter from the caller's identity, never taken from tool input.

### Operations
- `assign_todo({ member, title, priority, description?, messageId?, default?, defaultBy?, urgent?, projectCode? })`
  → `{ id }`. Caller ≠ member; the member must exist. The body goes in `description`, or `messageId`
  points at a message; at least one is required. For a **human** target `default` and `defaultBy` are required, with today's
  one-question, stands-on-its-own rules. `urgent` keeps today's phone push and its limits.
- `complete_todo({ id, answer? })`: if the item has `from`, `answer` is required, and it is sent to the
  asker as a message (a reply to `messageId` when there is one, naming the task and its default otherwise).
  Send first, then remove, so a failure can't lose the answer.
- `update_todo`: the owner may change the priority of an assigned item. `from`, `messageId`, `default*` are fixed.
- `list_assigned_todos()`: open items the caller has put on others' lists, overdue ones flagged. The cycle prompt
  shows them as "Waiting on others", replacing whatever does this for open `decide`s today. An item that passes `defaultBy` must
  wake or reach the asker at least as reliably as an overdue `decide` does now.
- `close_assigned_todo({ member, id, outcome: 'answered' | 'default-applied' | 'withdrawn', note })`: only by the
  item's `from`. `default-applied` only after `defaultBy`. `answered` is for an answer given in chat.
  The owner gets the note as an FYI for `default-applied`.
- A human's reply in a linked message's thread closes the linked task, as it closes a `decide` today.
- `ask: 'decide'` on `send_message` / `supersede_message` is refused with an error that names `assign_todo` and its
  fields. `ask: 'fyi'` stays, and a new thread to a human must carry it.
- **Concurrency:** other members, the dashboard, the CLI and the owner's own cycle now write one `todo.json`.
  Give all mutations a cross-process lock (O_EXCL lock file, stale after ~10 s) and temp-file + rename.
- REST: `GET/POST /api/members/:m/todos`, `PATCH|DELETE /todos/:id`, `POST /todos/:id/complete {answer?}`. Drop the whole-list
  `PUT` and the index-based UI edits. Keep the existing cross-site guard on every write.
- CLI: `node scripts/todo.mjs list|assign|complete|close … --as <member>`, body on stdin, `--json`. For humans and host scripts.

### UI
- "Needs you" becomes **My tasks**: the human's own task list. Assigned items show who asked, the default, its date and
  overdue state, with **Answer** (inline text, completes), **Done**, priority, open thread, and **Chat about this**.
  A count badge in the nav. The old `#/needs…` address redirects.
- The FYI digest moves to the human's Messages view.
- Every member's Todos tab uses the same item component.

### Chat about this
A button on a message and on a task. `POST /api/chat/sessions` takes `about: { messageId } | { member, todoId }`.
- The chat partner is the message's sender, or the task's `from`; for a task with no `from`, its owner. If that is a
  human or system member, the button is absent.
- The server builds the seed (full body, thread subject, task fields) into the session's context, not as a turn
  the human appears to have typed. The pane shows what the chat is about; the composer is empty and focused.
- If a chat with that member is already open (one chat per member), open it and add the item to it as context.
- `agent-rules/chat.md`: if the chat settles an assigned task, the member closes it with `close_assigned_todo`.

### Migration framework
- `scripts/lib/migrate.mjs` runs `scripts/lib/migrations/NNN-name.mjs` in order. Each exports
  `{ id, describe, run({ teamDir, dryRun, log }) }`. The version is stored in `team/schema.json` `{ "version": N }`;
  missing means 0. `init.mjs` writes the latest.
- Runs at loop startup, before the first pass, under a lock; also `node scripts/migrate.mjs [--dry-run]`.
  Every step is idempotent, copies each file it will change to `team/archives/migrations/<id>/` first, and stops on error
  leaving the version unchanged.
- `001-decides-to-tasks`: each open `decide` (not resolved, not superseded) becomes an assigned task on each human
  recipient's list with `from`, `messageId`, `default`, `defaultBy`, `urgent`, and a title from the subject. The message
  itself stays in its mailbox. Nothing else in anyone's inbox moves.

## Track B: dashboards

### Composition: an update should touch one small thing
```
team/members/<name>/dashboard/
  dashboard.json         { headline, status: ok|watch|trouble, layout: [ { title?, panels: [id, …] }, … ] }
  panels/<id>.json       { type, title?, feed?, …props }
  components/<name>.html a reusable HTML/CSS/JS component the member wrote; panels use it as type "custom:<name>" with props
  feeds/<name>.mjs|.sh|.py   a script that prints JSON: live data, run with the member's own access
```
- **Built-in panel types**, drawn by teamos's own Svelte code: `stats`, `meter`, `project` (title, status, summary, next,
  ref links), `projects` (list of those), `list`, `table`, `chart` (line/bar/spark), `timeline`, `markdown`, `links`.
  Any prop may bind to feed data: `{ "$feed": "usage", "path": "accounts.0.pct" }`. Keep the binding that simple.
- **`custom:<name>`** gives full latitude: the component's HTML in a sandboxed frame, with a small stylesheet
  matching the theme and a `teamos` bridge (`teamos.props`, `teamos.feed(name)`, `teamos.onUpdate(fn)`).
- A bad panel shows its own error. It never blanks the page.

### Live data with the member's access
- A feed runs **server-side**, in the dashboard process's host, as the same user, working directory and environment that a chat
  or cycle of that member gets. So it can use anything the member can (gh, flyctl, ssh, the repo), and the
  browser never holds a credential.
- Runs only while someone is looking, and on refresh: cached (default 60 s, `refresh` in a sidecar or header comment, min 15 s),
  one run at a time per feed, 20 s timeout, 256 KB output cap, process tree killed. A failure keeps the last good value and says so.
- A feed can also be a **data file** written from outside: `team/.logs/dashboards/<name>/<feed>.json`. This is how a
  member whose data lives elsewhere (Admin, on the host) publishes. Its mtime is the "as of". Check log pruning leaves it alone.
- Feed names match `^[a-z0-9][a-z0-9-]*$`; resolve real paths and refuse anything outside the member's folder.

### Safety
- The frame is `sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox"`, **never** `allow-same-origin`, with a CSP that
  allows inline script/style and data images only. Feed values reach it by `postMessage`. A dashboard must not be able to send
  messages, complete tasks or start chats as the viewing human. Test this against the real API guard.
- Built-in panels render text as text. Markdown goes through the existing renderer.

### Freshness
teamos, not the member, stamps it: every panel shows when it last changed or its feed last succeeded. A feed older than 3× its refresh,
or a written panel untouched for 7 days, is marked stale.

### Tools, UI, rules
- MCP: `get_dashboard()`, `set_dashboard({ headline?, status?, layout? })`, `set_panel({ id, …panel })` (adds or replaces; new ids join the
  last section), `remove_panel({ id })`. Validation errors come back in the tool result. Components and feeds are plain files.
- A **Dashboard** tab on each member, first when it exists. A team **Overview**: one card per member with status, headline and age.
- `docs/dashboards.md` and a short `agent-rules/dashboard.md` (read when building one); two or three lines in `cycle.md`:
  update your dashboard in the cycle that changes the picture, never spend a cycle only on it, no routine status messages. Never print a secret from a feed.
- `state.md` stays the member's private working memory; the dashboard is the human's view. Don't copy one into the other.
- `002-dashboards`: gives each active AI member without a dashboard a one-panel starter and one `later` todo to build
  its own, pointing at the rules file.

## Ownership, to keep merges small
- A owns `scripts/lib/tasks/`, `scripts/lib/migrate.mjs`, `scripts/lib/chat/`, `NeedsYou.svelte`, the messaging `ask` rules.
- B owns `scripts/lib/dashboards/`, `ui/src/server/dashboards.ts`, `ui/src/components/dashboard/`.
- Both add small hooks to `mcp-server.mjs`, `api-plugin.ts`, `MemberDetail.svelte`, `cycle.md`, `README.md`: keep those edits minimal and grouped.
