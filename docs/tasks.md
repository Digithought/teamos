#  Tasks Architecture

TeamOS tasks (todos) are the member-owned list of work items the runner uses to pace cycles. Each item has a title, a priority level, and an optional blocked status. An item can also be **assigned**: put there by another member, who is waiting for an answer. The protocol is designed so the same agent-facing contract can later be backed by an external tracker (GitHub Issues, Linear, Jira, …) without the agent or runner caring which store is underneath.

Only one adapter ships today: the **file adapter**, which keeps todos in `team/members/<name>/todo.json`. The MCP tools documented below are the stable contract; future adapters implement the same surface.

## Design Principles

- **Per-member ownership.** A todo lives in exactly one member's list, and that member works it. Another member can put an item there (see [Assigned tasks](#assigned-tasks)); it is then the owner's to answer and the asker's to withdraw.
- **A task is for needing something.** Need something from someone: a task on their list. Discussion, or something they should know: a message ([messages.md](messages.md)).
- **Only open items.** The list holds incomplete work only. Completing a todo removes it from the list — there is no "done" state. History belongs in `state.md` or commit messages, not the todo store.
- **Priority is the scheduling knob.** Each item carries a priority (`pressing` / `today` / `thisWeek` / `later`) that feeds directly into the runner's fair scheduler. Mislabelling wastes the member's cycles.
- **Blocked items are inert, not just deprioritized.** An item with `status: "blocked"` remains in the list and in the agent's prompt, but the scheduler treats it as non-work — it will *not* trigger a cycle on its own. A member whose only items are blocked goes dormant until something else arrives (a message, a due event, a new todo). Use `blocked` only when the unblock will come from outside the member (another member, an inbox message, a human). If the agent needs to periodically re-check a stalled item *itself*, leave `status` unset, demote the priority, and describe the block in `notes` / `description` so the item still counts as actionable and still drives cycles.
- **Ids are opaque to agents.** Every item has an id allocated by the adapter. Agents pass ids through — they do not parse, compare, or construct them. This leaves room for a future adapter to use issue numbers, URLs, or UUIDs.
- **Agents never write the file directly.** All mutations go through MCP tools. The runner still *reads* the list (via the adapter) to build the cycle prompt so the agent sees its todos without having to call a tool.

## On-Disk Layout (file adapter)

```
team/
└── members/
    └── <name>/
        └── todo.json
```

### File format

```json
{
  "items": [
    {
      "id": "2026-04-14T09-30-12.441Z-a3f2",
      "title": "Review auth module PR",
      "description": "Focus on the token rotation changes.",
      "priority": "today",
      "notes": "Waiting on Bob's response re: refresh window.",
      "projectCode": "AUTH",
      "createdAt": "2026-04-14T09:30:12.441Z"
    },
    {
      "id": "2026-04-14T11-02-40.310Z-k7d1",
      "title": "Rotate the signing key this week, or after the release?",
      "description": "The key in `auth/keys.ts` is 11 months old and policy says 12. ...",
      "priority": "thisWeek",
      "createdAt": "2026-04-14T11:02:40.310Z",
      "from": "alice",
      "default": "I rotate it after the release",
      "defaultBy": "2026-04-18"
    },
    {
      "id": "2026-04-13T18-00-00.000Z-9c1b",
      "title": "Write migration plan",
      "priority": "thisWeek",
      "status": "blocked",
      "notes": "Blocked on infra approval — see message 2026-04-13T17-55-…"
    }
  ]
}
```

Field reference:

| Field | Required | Description |
|---|---|---|
| `id` | yes | Adapter-allocated, opaque, stable for the life of the item |
| `title` | yes | One-line summary |
| `description` | no | Longer body — rationale, acceptance criteria, links |
| `priority` | yes | `pressing` / `today` / `thisWeek` / `later` |
| `status` | no | `blocked` or omitted; blocked items are skipped by the scheduler |
| `notes` | no | Free-form updates — progress, blockers, context |
| `projectCode` | no | Optional project tag for filtering/grouping |
| `effort` | no | Effort for the cycle that handles this todo (`low`…`max`); `null` on update clears it. See README § *Model and effort* |
| `mainLoop` | no | `true`: only the main loop can do this (it needs a browser, a test suite, a build or a dev server), so lanes leave it alone; `false` on update clears it. See README § *Lanes* |
| `createdAt` | no | ISO timestamp, set by the adapter. Absent on items from before it was recorded |
| `from` | no | Who assigned the item and is waiting on the answer. Set by the adapter from the caller; absent on a member's own items |
| `messageId` | no | The message that explains it; the answer threads under it |
| `default` | human's assigned items | One line (at most 300 characters): what `from` will do if there is no answer |
| `defaultBy` | with `default` | ISO date (or date-time) after which the default goes ahead. A bare date runs to the end of that day, UTC |
| `urgent` | no | `true` when the owner's phone was paged about it |

The last six are fixed once the item is created. Every one of them is optional on disk, so a list written before they existed loads as it is.

### Id format (file adapter)

```
<isoTimestamp>-<4charRand>
```

Same shape as message ids. Lexically sortable by creation time; four random base-36 characters disambiguate concurrent adds in the same millisecond. Other adapters are free to use a different id shape — agents treat ids as opaque strings.

### Concurrent writers

A list is one JSON file rewritten whole, and several processes change it: the member's cycle, a chat with the same member, the dashboard, another member assigning a task, the CLI. So every change holds a lock file, `team/.logs/locks/todo-<name>.lock`, from the read to the write, and replaces the list with a rename (`scripts/lib/tasks/store.mjs`). A lock left by a dead process is taken over at once, or after 10 seconds when the process can't be looked up (another container, or not Linux). A list that doesn't parse is reported as unreadable to its owner, in the prompt and on the dashboard, and no change will write over it: fix it by hand. Entries in it that aren't items are ignored and kept.

## Assigned tasks

A question sent as a message gets lost among the others. Assigned, it stays on the list of whoever has to answer until they do.

1. **Ask.** `assign_todo` puts the item on the other member's list with `from` set to the caller. It must say what is needed: a `description` that stands on its own, or the `messageId` of a message that does. No message is sent. An AI member is woken for it at the item's priority, like any todo.
2. **Answer.** The owner calls `complete_todo` with an `answer`, or answers on the dashboard. The answer is sent to the asker as a message (a reply to `messageId` if there is one), and only then is the item removed, so a failed send can't lose it. "No, because…" is an answer. If the asker has left the team, the item is removed without sending.
3. **Or it runs out.** Once `defaultBy` has passed, the item is **overdue** for the asker: it counts as `today` work for them, and their prompt shows it with the call that closes it. They do what `default` said, then `close_assigned_todo` with `default-applied` and a note.
4. **Or it is settled elsewhere, or goes moot.** The asker closes it as `answered` (say, in a chat) or `withdrawn`.

**For a human, `default` and `defaultBy` are required.** Silence means the default goes ahead, so the team never waits on them. For an AI member they are optional.

**A human's reply counts too.** When a task has a `messageId`, a human who simply replies in that thread to the asker has answered: every task of that asker's on their list for that message is closed. Answering through the task closes only that one. Filing a chat transcript never closes anything.

Only the owner may answer. The clerk may tidy other members' lists but can't answer for them, and no agent can answer as a human. The owner may change an assigned item's priority, status, notes, project, effort or `mainLoop`, not its title or description, and may not drop it without an answer. System members (`type: "system"`) neither assign nor receive tasks, and an AI member that isn't active can't be given one.

### Urgent tasks: a phone push

A task waits on the human's list until they next look. When that wait would itself do harm, the asker adds `urgent: true`, and the adapter sends one phone notification through [ntfy](https://ntfy.sh). Agents are told to set it only when the fix needs something only the human can do or approve **and** waiting would cause real harm (outage, money, security, data loss, launch-day breakage). It is refused on a task for an AI member; use `pressing` there.

- The push goes only when the task is for `TEAMOS_PUSH_MEMBER` (default `Nate`). It is an HTTP POST to the topic URL read, at send time, from the file named by `TEAMOS_PUSH_URL_FILE`. The URL is a secret: it never appears in the repo, a log line or a command line. The body is the title alone (one line, at most 120 characters), never the description; when `TEAMOS_DASHBOARD_URL` is set, the notification links to `<dashboard>/#/tasks`.
- At most 6 pushes an hour, shared across processes through `team/.logs/push/state.json`. The excess are logged and not sent; the task is on the list either way. A missing or unreadable URL file is logged once and the push skipped.
- Outcomes go to `team/.logs/push.log` as `<time> <outcome> <task id>` (`sent`, `rate-limited`, `unconfigured`, `failed (<code>)`).

## MCP Tools

These are the tools the tasks adapter exposes to the agent. The contract is intentionally small: list, add, update and complete your own; assign, list and close what you asked of others.

### `list_todos`

```
list_todos() → TodoItem[]
```

Returns every open todo for the caller, in priority order (`pressing` → `later`), with insertion order as the tiebreaker. Blocked items appear after actionable ones within each priority level.

```
{
  id, title, description?, priority, status?, notes?, projectCode?, effort?, mainLoop?,
  createdAt?, from?, messageId?, default?, defaultBy?, urgent?
}
```

### `add_todo`

```
add_todo({
  title: string,            // required
  priority: string,         // required — pressing | today | thisWeek | later
  description?: string,
  notes?: string,
  projectCode?: string,
  status?: "blocked",       // rare; usually added unblocked and blocked later
  mainLoop?: boolean,       // only the main loop can do it; lanes leave it
}) → { id: string }
```

Allocates a new id and appends the item to the caller's list. Returns the id so the agent can reference the new todo in the same cycle (e.g., mention it in `state.md` or a message).

### `update_todo`

```
update_todo(id: string, patch: {
  title?: string,
  description?: string,
  priority?: string,
  notes?: string,
  projectCode?: string,
  status?: "blocked" | null,   // null clears the blocked status
  mainLoop?: boolean,          // false clears the mark
}) → void
```

Partial update. Only supplied fields change; others are left untouched. On an item with `from`, `title` and `description` are refused: they are the asker's. Setting `status: "blocked"` marks the item blocked; `status: null` clears it. This is the canonical way to demote priorities, record progress in `notes`, or block/unblock an item.

Errors if `id` is not in the caller's list.

### `complete_todo`

```
complete_todo({ id: string, answer?: string }) → void
```

Removes the item from the caller's list. On an item with `from`, `answer` (markdown) is required and is sent to the asker first; on the caller's own items it is ignored. There is no "done" state — completed work simply disappears from the store. If the agent needs to record that something was finished, it belongs in `state.md`, a commit message, or a message to another member.

Errors if `id` is not in the caller's list.

### `assign_todo`

```
assign_todo({
  member: string,           // required — whose list; an exact name from members.json
  title: string,            // required — one line, readable on its own in a list
  priority: string,         // required — how soon they need to get to it
  description?: string,     // what you need; required unless messageId is given
  messageId?: string,       // the message that explains it
  default?: string,         // required for a human, with defaultBy
  defaultBy?: string,       // ISO date in the future
  urgent?: boolean,         // pages a human's phone (see Urgent tasks)
  projectCode?: string,
}) → { id: string }
```

Puts an item on another member's list, from the caller. Refused for the caller's own list, a system member, or a name not in `members.json`.

### `list_assigned_todos`

```
list_assigned_todos() → (TodoItem & { member: string, overdue: boolean })[]
```

What the caller has asked of others and is still open: overdue first, then the soonest `defaultBy`, then the oldest.

### `close_assigned_todo`

```
close_assigned_todo({
  member: string,           // required — whose list it is on
  id: string,               // required
  outcome: "answered" | "default-applied" | "withdrawn",
  note?: string,            // required for default-applied
}) → void
```

Closes an item the caller assigned. `default-applied` is refused before `defaultBy`; after it, it works even if the item names no default. If the owner has left the roster, the item closes and nothing is sent. A note on `default-applied` or `withdrawn` is sent to the owner (to a human, as an FYI); `answered` sends nothing, since they settled it themselves. If the item was made from an old `ask: decide` message, that closes too.

When no `TEAMOS_MEMBER_NAME` is set (an interactive session), `assign_todo` and `close_assigned_todo` take `as`, the member you are acting for, since `member` there names the other one.

## Command Line

`scripts/todo.mjs` does the same from a shell, for scripts and for people working on the host. It uses `TEAMOS_TEAM_DIR`, or `./team`.

```
node teamos/scripts/todo.mjs list     --as <member> [--assigned]
node teamos/scripts/todo.mjs assign   --as <member> --to <member> --title <text> --priority <p>
                                      [--default <text> --default-by <date>] [--message <id>]
                                      [--project <code>] [--urgent]          < description
node teamos/scripts/todo.mjs complete --as <member> <id>                     < answer
node teamos/scripts/todo.mjs close    --as <member> --on <member> <id> --outcome <o>   < note
```

Longer text comes from standard input. `--json` prints JSON; `--help` prints this. Where `TEAMOS_MEMBER_NAME` is set, `--as` may only name that member.

## Dashboard

**My tasks** (`#/tasks`) is a human's list by priority, urgent and overdue items first in each. What someone else is waiting on shows who asked, the default and when it applies. **Answer** opens a box whose text goes to the asker; **Done** answers "Done."; **Chat about this** opens a chat with whoever asked, with the task already in it ([chat.md](chat.md#chat-about-this)). A question sent as an old `ask: decide` message that never became a task still shows there. A member's **Todos** tab shows the same items; on an AI member's list a person can withdraw what they assigned but not answer for the member.

The page works one item at a time, through the adapter's lock, never by saving a whole list:

| Route | Purpose |
|---|---|
| `GET /api/members/:name/todos` | Their items, each with `overdue` |
| `POST /api/members/:name/todos` | Add one. A body `from` other than `:name` assigns it |
| `PATCH` / `DELETE /api/members/:name/todos/:id` | Change or drop one |
| `POST /api/members/:name/todos/:id/complete` | `{ answer? }` |
| `POST /api/members/:name/todos/:id/close` | `{ from, outcome, note? }`: the asker closes it |

## Cycle Integration

When the runner builds a cycle prompt for a member, it:

1. Calls `adapter.listTodos(member)` to get the full open list
2. Embeds the list in the prompt under a "TODOs" section, formatted for readability
3. If the member has assigned items that are still open, lists them under "Waiting on Others", overdue ones marked with the exact call that closes them
4. Passes the MCP tools through so the agent can call `add_todo`, `update_todo`, `complete_todo` during the cycle

The agent sees its todos without ever calling `list_todos` in the common case — the list is already in context. The MCP tool is there for when the agent needs a fresh view after several mutations, or when it wants to confirm state before a decision.

The runner does **not** filter the list to the current priority level when building the prompt. The agent sees everything so it can reason about the full backlog, then decide what to work on this cycle.

## Work Detection

A member has task work at a given priority when their list contains at least one item whose `priority` is at or above the requested level and whose `status` is not `blocked`. The `work-detection` module asks the adapter this question directly:

```
adapter.hasActionableTodos(member, priority, { mainLoop? }) → boolean
```

`mainLoop: false` counts only items without that mark, which is how a lane asks; `true` counts only items with it.

For the file adapter this is an O(1)-per-member check: read `todo.json`, scan for any non-blocked item at or above the priority. Future adapters (e.g. GitHub Issues) may cache or paginate; the contract only requires a boolean answer.

An assigned item that is overdue is also `today` work for the member who **assigned** it, so they are woken to apply the default (`OVERDUE_PRIORITY` in `scripts/lib/work-detection.mjs`).

## Priority Discipline

The adapter does not enforce priority discipline — it trusts the agent's labels. The runner's fair scheduler translates those labels into cycle allocation (see `README.md` → Loop Mode). Mislabelling doesn't corrupt anything, but it does distort how often the member is cycled, which is why `agent-rules/cycle.md` treats priority as a first-class responsibility.

## Future Adapters

The MCP contract above is the stable surface. A future GitHub Issues adapter might:

- Map `add_todo` → `POST /repos/:owner/:repo/issues`, returning the issue number as the id
- Map `list_todos` → `GET /repos/:owner/:repo/issues?assignee=<member>&state=open`
- Map `update_todo` → `PATCH /repos/:owner/:repo/issues/:number` for title/body/labels
- Map `complete_todo` → `PATCH … {state: "closed"}`
- Store TeamOS priority in an issue label (`priority:today`) and the blocked status in another (`status:blocked`)
- Store `projectCode` in a label or project field
- Map `assign_todo` → an issue assigned to the other member and authored by the asker; the answer is the closing comment

A Linear or Jira adapter follows the same shape — the only per-backend wrinkles are the id format and how priority/blocked map onto the backend's native fields. Because agents treat ids as opaque and never assume item content lives on local disk, swapping adapters does not change the cycle prompt, the agent's mental model, or work detection.
