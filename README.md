# TeamOS

TeamOS is a virtual workplace system that orchestrates AI and human team members through structured work cycles. Each AI member gets a small *cycle* at a time to perform a unit of work, respond to messages, advance projects, and collaborate with other members.

TeamOS lives as its own repository and integrates into any project, giving every repo the same team orchestration without duplicating code. It can run locally against a git repo or be deployed to the cloud (Fly.io) with S3 storage.

## How It Works

Team members are defined in a `team/` workspace directory within the host project. Each member has a profile, current state, todo list, schedule, and inbox. A runner script processes members through fair-scheduled, priority-weighted cycles, invoking an AI agent (Claude, Cursor, Augment) for each.

The runner provides full context — organization docs, news, projects, and the member's own files — then syncs after each member completes. A clerk agent runs after each pass for cleanup (archiving old news, removing stale schedule items, etc.).

**Adapters** make the system pluggable:
- **Messaging** — File-backed master store exposed to agents over MCP (see `teamos/docs/messages.md`). The contract is designed so a future SMTP/IMAP adapter could drop in without changing the agent contract.
- **Tasks** — File-backed per-member todo list exposed to agents over MCP (see `teamos/docs/tasks.md`). A future GitHub Issues / Linear / Jira adapter can drop in against the same tool surface.
- **Triggers** — File-backed per-member commit subscriptions that wake a member when new host-repo commits match path globs, author, or commit-message patterns (see `teamos/docs/triggers.md`). A future GitHub webhook adapter can drop in against the same tool surface.
- **Watches** — File-backed per-member subscriptions to named host-side probes registered by humans in `teamos.config.json`; a member wakes when a probe's result *changes* (see `teamos/docs/watches.md`). Covers conditions no message, todo, event or commit reports — a supervisor that exited, a queue that drained.
- **Sync** — Git commit/push (default) or S3-compatible storage (Tigris, MinIO)
- **Agent** — Claude Code CLI (default, works headless), Cursor, or Augment (local only)

Each member can also build a **dashboard**: the page where a human reads how its long-running work stands, with live data from scripts it writes (see `teamos/docs/dashboards.md`).

### Package Structure

```
teamos/
├── README.md                    # This file — system architecture reference
├── teamos.config.json           # Default adapter configuration
├── Dockerfile                   # Container image for cloud deployment
├── fly.toml                     # Fly.io deployment config
├── scripts/
│   ├── run.mjs                  # Entry point — CLI parsing, main loop (slim)
│   ├── init.mjs                 # Project initialization
│   ├── migrate.mjs              # Upgrade a team's files by hand (the loop does it at startup)
│   ├── todo.mjs                 # Task lists from the command line
│   ├── note.mjs                 # Send a note to a member that is mid-cycle
│   ├── detach.mjs               # Package removal
│   └── lib/
│       ├── util.mjs             # Path helpers, time formatting
│       ├── scheduler.mjs        # Vruntime fair scheduler, weights, cadences
│       ├── state.mjs            # Scheduler state persistence (load/save/idle)
│       ├── config.mjs           # Config file loader + env var resolver
│       ├── work-detection.mjs   # Member loading, work scanning, system-event injection
│       ├── cycle.mjs            # Cycle/pass execution, prompt building
│       ├── maintenance.mjs      # Housekeeping, clerk invocation, efficiency
│       ├── lock.mjs             # Cross-process locks, and changing shared JSON files
│       ├── claims.mjs           # Which runner has which member; stop and pause
│       ├── lane.mjs             # Lanes: runners beside the main loop
│       ├── migrate.mjs          # Migration runner + team/schema.json
│       ├── migrations/          # Numbered steps, NNN-name.mjs
│       ├── logs.mjs             # Read-only log listing/reading for the dashboard's Logs tab
│       ├── notes/               # Notes to a running agent: store.mjs (files), hook.mjs (Claude Code hook)
│       ├── memos.mjs            # Memo rendering + per-member seen marks
│       ├── agents/
│       │   ├── index.mjs        # Registry + common invocation (spawn, timeout, logging)
│       │   ├── claude.mjs       # Claude CLI adapter + stream parser
│       │   ├── cursor.mjs       # Cursor agent adapter + stream parser
│       │   └── auggie.mjs       # Augment adapter
│       ├── messaging/
│       │   ├── index.mjs        # Interface + factory
│       │   ├── file.mjs         # File-backed master store + mailbox json
│       │   └── mcp-server.mjs   # Stdio MCP server exposing messaging + task + schedule tools
│       ├── tasks/
│       │   ├── index.mjs        # Interface + factory
│       │   ├── file.mjs         # File-backed todo.json adapter
│       │   ├── store.mjs        # Locked, atomic todo.json reads and writes
│       │   └── deadline.mjs     # default / defaultBy rules
│       ├── schedule/
│       │   ├── index.mjs        # Interface + factory
│       │   └── file.mjs         # File-backed schedule.json adapter + recurrence advancement
│       ├── triggers/
│       │   ├── index.mjs        # Interface + factory
│       │   └── file.mjs         # File-backed triggers.json adapter + git log scan
│       ├── watches/
│       │   ├── index.mjs        # Interface + factory
│       │   └── file.mjs         # File-backed watched.json adapter + probe runner
│       ├── dashboards/
│       │   ├── files.mjs        # Safe names and paths
│       │   ├── schema.mjs       # Panel types, their props, bindings to feeds
│       │   ├── feeds.mjs        # Runs feed scripts, reads data files
│       │   ├── store.mjs        # Reads and writes a dashboard (the MCP tools)
│       │   └── view.mjs         # What the web dashboard draws
│       ├── migrations/
│       │   └── 002-dashboards.mjs  # A starter dashboard for each active AI member
│       ├── chat/
│       │   ├── about.mjs        # "Chat about this": the item a chat was opened on
│       │   ├── prompt.mjs       # Chat prompt assembly + transcript rendering
│       │   └── session.mjs      # Live chat sessions for the dashboard
│       └── sync/
│           ├── index.mjs        # Interface + factory
│           ├── git.mjs          # Git add/commit/push (default)
│           └── s3.mjs           # S3-compatible sync (Tigris, MinIO)
├── agent-rules/
│   ├── cycle.md                 # Rules for member cycle agents
│   ├── chat.md                  # Rules for interactive chat sessions
│   ├── clerk.md                 # Rules for clerk agent
│   ├── clerk-efficiency.md      # Rules for weekly efficiency analysis
│   ├── daily-checkin.md         # Rules for daily check-in
│   ├── dashboard.md             # Rules for building a dashboard
│   ├── self-assessment.md       # Rules for weekly self-assessment
│   └── root.md                  # Section appended to host AGENTS.md
├── templates/
│   ├── *.d.ts                   # TypeScript type definitions
│   └── *-template.*             # File templates for new members
└── ui/                          # Web dashboard (Svelte + Vite)
    ├── package.json
    ├── vite.config.ts
    └── src/
```

### Workspace Structure

```
team/
├── org.md               # Organization description
├── members.json         # Member manifest
├── projects.json        # Goals and projects
├── memos.json           # Timely information for all members (seen marks in .logs/memos/)
├── schema.json          # Version of these files; written by migrations
├── messages/            # Master store — one file per message
│   └── <id>.md
├── members/
│   └── [memberName]/
│       ├── profile.md       # Member description
│       ├── state.md         # Current state of work
│       ├── todo.json        # Task list, including what others assigned
│       ├── schedule.json
│       ├── triggers.json    # Commit-trigger subscriptions + last-seen SHA
│       ├── watched.json     # Watch subscriptions (observations live in team/.logs/watches/)
│       ├── dashboard/       # The member's dashboard: panels, feeds, components
│       ├── inbox.json       # { items: [<messageId>, ...] } — current mail
│       ├── sent.json        # { items: [...] } — what this member has sent
│       └── archives.json    # { items: [...] } — handled / archived mail
├── data/                # Shared data artifacts
├── docs/                # Shared documentation
├── archives/            # Archived org-level items (memos, projects), and files as they were before a migration
└── .logs/               # Agent execution logs (git-ignored)
    └── dashboards/<name>/<feed>.json  # Dashboard data written from outside teamos
```

Messages live in a single master store (`team/messages/`). Per-member mailboxes are just lists of message ids — content is never duplicated. See `teamos/docs/messages.md` for the full protocol.

## Quick Start

### 1. Install teamos into your project

```bash
# Git submodule (recommended):
git submodule add https://github.com/Digithought/teamos.git teamos
node teamos/scripts/init.mjs

# Git subtree (works with git worktrees; submodules do not):
git subtree add --prefix=teamos https://github.com/Digithought/teamos.git main --squash
node teamos/scripts/init.mjs

# Symlink (teamos cloned elsewhere):
node /path/to/teamos/scripts/init.mjs
```

This creates the `team/` workspace with directories, empty manifests, and agent-rule references. It also installs a `teamos-tools` entry in the project's `.mcp.json` so the Claude CLI discovers the TeamOS MCP server. The entry uses `${TEAMOS_MEMBER_NAME}` env-var interpolation; the runner sets that variable per cycle, and the file itself is never modified between cycles. Other servers in `.mcp.json` are preserved on re-init.

### 2. Add a team member

Create a member directory with a profile:

```bash
mkdir -p team/members/alice
```

The member's `inbox.json`/`sent.json`/`archives.json` are created on demand the first time a message lands for or from them — there's no scaffolding step.

`team/members/alice/profile.md`:
```markdown
---
name: alice
title: Software Engineer
roles: [developer]
active: true
type: ai
effort: high          # optional — overrides the run-wide effort; `model:` likewise
personality:
  openness: 8
  conscientiousness: 9
  extraversion: 5
  agreeableness: 7
  neuroticism: 3
---
Alice is a detail-oriented software engineer focused on backend systems.
```

Add her to `team/members.json`:
```json
{
  "members": [
    {
      "name": "alice",
      "title": "Software Engineer",
      "roles": ["developer"],
      "active": true,
      "type": "ai"
    }
  ]
}
```

Human members may also carry an optional `"email"` field that the dashboard uses to map proxy/SSO identity headers to the member — see the **Authentication** section below.

Create her initial files:
```bash
cp teamos/templates/todo-template.json team/members/alice/todo.json
cp teamos/templates/schedule-template.json team/members/alice/schedule.json
cp teamos/templates/state-template.md team/members/alice/state.md
```

### 3. Run cycles

```bash
# See who has work
node teamos/scripts/run.mjs --dry-run

# Run in loop mode (default) — continuous scheduling with 2-hour intervals
node teamos/scripts/run.mjs

# Run a single pass, then exit
node teamos/scripts/run.mjs --once

# Run only a specific member
node teamos/scripts/run.mjs --member alice

# Use a different agent
node teamos/scripts/run.mjs --agent cursor

# Use S3 sync instead of git
node teamos/scripts/run.mjs --sync s3

# Don't auto-commit
node teamos/scripts/run.mjs --no-commit
```

### Runner Options

| Option | Default | Description |
|---|---|---|
| `--agent <name>` | `claude` | Agent adapter: `claude`, `cursor`, or `auggie` |
| `--model <name>` | config `model`, then `opus` | Run-wide model; member profiles override it (see **Model and effort**) |
| `--effort <level>` | config `effort`, then `medium` | Run-wide effort; member profiles and work items override it |
| `--messaging <name>` | `file` | Messaging adapter: `file` |
| `--tasks <name>` | `file` | Tasks adapter: `file` |
| `--schedule <name>` | `file` | Schedule adapter: `file` |
| `--triggers <name>` | `file` | Triggers adapter: `file` |
| `--watches <name>` | `file` | Watches adapter: `file` |
| `--sync <name>` | `git` | Sync adapter: `git` or `s3` |
| `--priority <level>` | `pressing` | Highest priority to include |
| `--member <name>` | — | Only run cycles for a specific member |
| `--max-cycles <n>` | `10` | Maximum cycle passes per scheduling pass |
| `--once` | — | Run a single pass, then exit |
| `--loop` | *(default)* | Enable continuous scheduling loop |
| `--interval <min>` | `120` | Minutes between passes |
| `--push` | — | Push to remote after each commit (git sync) |
| `--no-commit` | — | Skip automatic sync after each cycle |
| `--[no-]leftover-check` | on with `--no-commit` | After a clean cycle, resume the member's session once to commit, stash or revert uncommitted changes it left in the checkout |
| `--no-clerk` | — | Skip clerk agent after each pass |
| `--clerk-only` | — | Run only the clerk agent, then exit |
| `--weight <pri:n>` | `pressing:8, today:4, thisWeek:2, later:1` | Priority weight for fair scheduling (repeatable) |
| `--cadence <pri:dur>` | `pressing:0h, today:4h, thisWeek:1d, later:3d` | Min time between serving a priority (repeatable) |
| `--budget <pri:n>` | — | Optional max member cycles at a priority per pass (repeatable) |
| `--lane <name>` | — | Run as a lane beside the main loop (see **Lanes**); needs `--members` |
| `--members <a,b>` | — | Who the lane may run |
| `--lane-prompt <file>` | — | Text added to every prompt in the lane |
| `--lane-heavy` | — | The lane runs members for work marked `mainLoop`; needs `--lane-prompt` |
| `--dry-run` | — | List members with work, don't invoke agent |

### Member identity and leftovers

Each cycle's commits are authored as `<Member> (teamos)`; the committer stays whoever runs the
runner. Set `TEAMOS_GIT_AUTHOR_EMAIL` (e.g. `{member}@example.com`, lowercased name) for
per-member addresses; unset, the runner's own email is kept.

Members share one checkout (each lane has its own), and a cycle ends when the agent stops — background jobs and plans to
"finish next cycle" don't survive it. With the leftover check on, the runner snapshots the working
tree (outside `team/`) before each cycle; if a clean cycle added or changed anything uncommitted,
it resumes that member's session once with the list and asks it to commit, stash or revert each
path. Whatever is still left is logged for a person. Sessions therefore persist (Claude Code prunes
them after `cleanupPeriodDays`).

### Model and effort

Every Claude spawn — cycle, clerk, chat — is given a `--model` and an `--effort` (`low`, `medium`, `high`, `xhigh`, `max`). They resolve in this order, the later one winning:

1. **Defaults** — `opus`, `medium`.
2. **Config** — top-level `model` / `effort` in `teamos.config.json`. For dashboard chats, `chat.model` / `chat.effort` then override these.
3. **CLI** — `--model` / `--effort` on the runner.
4. **Member profile** — `model:` / `effort:` in the member's `profile.md` frontmatter. An unknown effort there is logged and ignored.
5. **Work items** (effort only) — a todo, event, commit trigger or watch may carry `effort`, and so may a message, but only when a human sent it; the adapter refuses it from an agent. A cycle runs at the **highest** effort among the items it serves at its priority, where an item without one counts as the member's. So a lone low-effort event (a light check-in) runs low, but beside an ordinary todo it runs at the member's effort; a human who wants a message handled carefully sends it with `effort: high`.

The clerk runs at the run-wide settings. Each cycle log's header and `--dry-run` show the resolved model and effort, and which items set the effort. Cursor and Augment ignore both. The rules live in `teamos/scripts/lib/effort.mjs`.

### Loop Mode (Default)

The runner operates as a long-lived process with its own scheduling loop by default. Use `--once` for a single pass (e.g. CI or one-off run).

```bash
# Default: loop mode with 2-hour interval
node teamos/scripts/run.mjs

# Custom interval (90 minutes)
node teamos/scripts/run.mjs --interval 90

# Single pass, then exit
node teamos/scripts/run.mjs --once
```

In loop mode the runner:

1. Runs a full scheduling pass (no hard time limit)
2. If the pass completes before the interval elapses, **idles** — polling every 30 seconds for new work or a `.stop` file
3. If new work arrives during idle at **pressing** or **today** priority, starts the next pass early. Lower-priority work waits for the interval timer.
4. If the pass overruns the interval, starts the next pass immediately

**Fair scheduling** — Priority levels are assigned weights that determine their proportional share of cycles:

| Priority | Default weight | Approximate share |
|---|---|---|
| `pressing` | 8 | ~53% |
| `today` | 4 | ~27% |
| `thisWeek` | 2 | ~13% |
| `later` | 1 | ~7% |

The scheduler tracks a virtual runtime (vruntime) for each priority. Each pass, it picks the priority with the lowest vruntime that has work. After running a cycle, vruntime advances by `1 / weight` — so higher-weight priorities advance slower and accumulate more cycles over time. A deficit cap prevents a newly-active priority from monopolizing cycles to "catch up" after a long idle period. Override weights with `--weight <priority>:<n>` (repeatable).

**Wake markers** — A message from a system member (a machine sender such as `Monitor`, `type: "system"` in `members.json`; see `teamos/docs/messages.md`) can run its recipient at once instead of waiting its turn. After delivering one, the host touches `$TEAMOS_WAKE_DIR/<Member>`. A marker newer than the last one the runner took, for a member whose inbox holds a message from a system member, runs that member next at `pressing`: within 5 seconds when idle, or as soon as the member running now finishes (the rest of that cycle yields and is rescanned after). A marker for any other mail is used up and logged, and a member woken in the last 10 minutes waits for its normal turn. The runner never writes to the wake dir (the last mtime taken is kept in `scheduler-state.json`), so mount it read-only into the runner's environment and only the host can create markers. With `TEAMOS_WAKE_DIR` unset there are no markers. See `scripts/lib/wake.mjs`.

**On-time events** — A schedule event its owner marked `onTime` takes the same path once it is due: the owner runs next, instead of after everyone ahead of them. See `teamos/docs/schedule.md` § *On-time Events*.

**Cadence** — Each priority has a minimum cooldown between serves, matching its urgency tempo:

| Priority | Default cadence | Effect |
|---|---|---|
| `pressing` | 0 | Always eligible |
| `today` | 4 hours | Served a few times per day |
| `thisWeek` | 1 day | Served daily |
| `later` | 3 days | Served every few days |

If there's no pressing work, the runner won't churn through lower-priority work every pass — it waits until each priority's cadence elapses before making it eligible again. Override with `--cadence <priority>:<duration>` (e.g. `--cadence today:2h`, `--cadence later:5d`).

**Cycle budgets** — Optional per-pass safety rails to cap how many member cycles run at a given priority. By default all priorities are unlimited. Use `--budget <priority>:<count>` to cap a level (e.g. `--budget later:3`).

**Member ordering** — Within each priority level, members are served in **round-robin** order so that no single member monopolizes. The rotation state is persisted in `scheduler-state.json` across restarts.

Scheduling state (vruntimes, last-served timestamps, round-robin positions) is persisted to `team/.logs/scheduler-state.json` so that interruptions and restarts maintain fairness. On startup the runner restores the saved state; if the file is missing or corrupted it initializes all priorities at equal footing.

With `--once`, the runner behaves as a single pass with a 1-hour hard time limit.

### Stopping the Runner

Create a `team/.stop` file to gracefully halt the runner between members:

```bash
touch team/.stop
```

The runner checks for this file before each cycle, between each member, and during idle waits. When found, it commits any completed work, removes the stop file, and exits. In loop mode, this exits the outer loop as well.

It stops every runner on this `team/`: the first to see the file passes the request to the others before removing it. To stop one, touch its own file instead: `team/.logs/main.stop` for the main loop, `team/.logs/<lane>.stop` for a lane.

### Pausing the Runner

Create `team/.pause` to halt the runner without exiting — useful when you need to do manual git work on a deployed pod (where `.stop` would let the container exit and the platform shut the machine down).

```bash
touch team/.pause      # runner parks at next checkpoint, process stays alive
rm team/.pause         # resume
```

Pause is checked at the same three points as stop (before each cycle, between members, during idle waits). Unlike `.stop`, the runner does not delete the file — you remove it yourself to resume. If both files exist, `.stop` wins. A pause holds every runner.

### Lanes

The loop runs one member at a time. A lane is a second runner beside it, on the same `team/`, so several members can work at once; start one per extra member you want running.

A lane runs from its **own checkout** of the host project, so two members never edit the same working tree. In it, `team` is a symbolic link to the main checkout's `team/`, which must not be tracked by git there. Its `teamos/` must be the same version as the main one's.

```bash
git clone <host-project> ~/lanes/think && cd ~/lanes/think
git submodule update --init teamos
ln -s /path/to/main/checkout/team team
node ~/lanes/think/teamos/scripts/run.mjs --lane think --members Ann,Bo --lane-prompt ~/lanes/think.md --dry-run
node ~/lanes/think/teamos/scripts/run.mjs --lane think --members Ann,Bo --lane-prompt ~/lanes/think.md
```

- `--members` is who the lane may run. The main loop still runs them too, whenever they are free: each cycle claims its member (`team/.logs/locks/run-<Member>.lock`), and a runner skips a member who is claimed. A claim whose runner died is free again at once, or within a minute after a container restart, and the dead runner's agent is ended first if it is still going.
- `--lane-prompt` is text added to every prompt in the lane, such as "no builds or test suites here".
- A todo or event marked `mainLoop: true` is one only the main loop can do: it needs a browser, a test suite, a build or a dev server. It gives a lane no reason to run its member, and the lane's prompt only names it. A due event so marked stays due after a lane's cycle. The main loop treats it like any other. Members set it with the todo and event tools, people on the dashboard or with `todo.mjs assign --main-loop`.
- Lanes come back within minutes, so they also leave the main loop a turn: when a member's cycle in a lane ends, no lane runs them again for 30 minutes (`MAIN_TURN_MS`) while they have marked work that is due by the main loop's own cadences. Before those cadences come round, or once the marked work is done, lanes aren't held back. If the main loop is busy for longer, a lane may run them once more, then waits again. New mail for them waits too, unless the main loop gets there first.
- A lane started with `--lane-heavy` helps the main loop with the marked work. It runs only members who have some, at the marked item's priority, and the cycle serves whatever else they have too. Marked items appear in full, set the effort, and due events are cleared, as in the main loop.
  - `--lane-prompt` is required: it says which marked work is allowed, such as "one browser at a time, no full test suites". The member leaves the rest marked for the main loop.
  - So that work it must leave doesn't bring it straight back, a heavy lane leaves a member alone for 30 minutes (`HEAVY_GAP_MS`) after their cycle in one.
  - The main loop's turn above doesn't hold a heavy lane back. Its cycles do start one for the other lanes.
- The main loop alone does the upkeep: clerk, housekeeping, migrations, recurring events, commit scans, watch probes, wake markers, on-time events and sync. A lane never commits for its members (`--no-commit`), and keeps its scheduling in `scheduler-state.<lane>.json`. So with the main loop stopped, a lane's members get no new trigger or watch matches.
- Cadences count per runner. A new lane waits a full `--cadence` before its first `today` work, unless you set it lower.
- `team/.stop` and `team/.pause` apply to lanes too; `team/.logs/<lane>.stop` stops one lane.
- A member who is running in a lane isn't woken by a marker or an on-time event until that cycle ends.

See `scripts/lib/lane.mjs` and `scripts/lib/claims.mjs`.

### Daily Check-in

The runner automatically ensures every active AI member has a recurring **Daily Check-in** schedule event (09:00 UTC daily). This prevents members from going dormant when they have no explicit tasks, messages, or events — giving them at least one cycle per day to be proactive.

When the event fires, the member follows the rules in `teamos/agent-rules/daily-checkin.md`. Check-ins are intentionally lightweight — if there's nothing to do, the member just goes back to sleep.

Automatic injection is on by default. Disable it by setting `schedule.autoEvents.dailyCheckin` to `false` in `teamos.config.json`:

```json
{
  "schedule": {
    "adapter": "file",
    "autoEvents": { "dailyCheckin": false }
  }
}
```

### Weekly Self-Assessment

The runner automatically ensures every active AI member has a recurring **Weekly Self-Assessment** schedule event (Fridays at 18:00 UTC). On startup, if a member's `schedule.json` lacks this event, the runner injects it.

Automatic injection is on by default. Disable it by setting `schedule.autoEvents.weeklySelfAssessment` to `false` in `teamos.config.json`.

When the event fires, the member follows the rules in `teamos/agent-rules/self-assessment.md` to produce a reflective evaluation covering:

- **Role fulfillment** — delivering on the job description
- **Strategic vs tactical balance** — big-picture and day-to-day
- **Cycle efficiency** — right-sized work, no wasted context
- **Tool & document effectiveness** — building, maintaining, and reusing
- **State/task/schedule hygiene** — keeping files concise and current
- **Communication quality** — clear, actionable, appropriately targeted
- **Project impact** — meaningful progress toward team goals

Each assessment also moves anything in `state.md` that should hold permanently — standing directives, role boundaries, lasting lessons — into a `## Standing notes` section of the member's `profile.md` (or a doc linked from it), so later state rollups can't drop it; the saved assessment and the summary to the manager both lead with what moved. Assessments are saved to `team/members/<name>/archives/assessments/YYYY-MM-DD.md`. The runner advances the recurring event's `time` automatically after a successful cycle — the member never bumps it manually. See `teamos/docs/schedule.md` for the full schedule protocol.

## Priority Levels

```
pressing  →  today  →  thisWeek  →  later
```

- **Pressing** — Timely; should be processed within an hour
- **Today** — Should be handled today
- **ThisWeek** — Handle this week
- **Later** — Nibble at when there is time

The runner uses a weighted fair scheduler to allocate cycles across priorities. Higher-weight priorities receive proportionally more cycles, but lower priorities are never starved. See the Loop Mode section for weight details.

## Updating teamos

When a new version changes what the files under `team/` hold, a migration brings an existing team up to date. **The loop runs any that are due at startup**, before its first pass, so updating is: pull the new version, then restart the loop. To look first, or to run them yourself with the loop stopped:

```bash
node teamos/scripts/migrate.mjs --dry-run   # say what would change; write nothing
node teamos/scripts/migrate.mjs
```

- `team/schema.json` holds the version, the number of the last step that ran. No file means 0. `init.mjs` writes the latest for a new team.
- Each file is copied to `team/archives/migrations/<step>/` before a step changes it.
- If a step fails, the version stays at the last one that finished, the loop logs the error and carries on, and the step runs again at the next start. The code reads files from before and after a step.
- `run.mjs --dry-run` only says what is due.

| Step | What it does |
|---|---|
| `001-decides-to-tasks` | Puts each open question in a human's inbox (an `ask: decide` message) on their task list, linked to the message. An archived one counts as dealt with. Overdue ones then wake the member who asked, to apply the default |

To add a step, create `scripts/lib/migrations/NNN-name.mjs` with the next number; the rules it must keep are at the top of `scripts/lib/migrate.mjs`.

## Work Detection

A member is given a cycle when any of these are true:
- Their inbox has a message at or above the current priority level — mail addressed To them counts as `pressing`, mail on which they are only Cc'd as `today` (see `teamos/docs/messages.md`)
- They have **todo items** at or above the current priority level (checked via the tasks adapter's `hasActionableTodos` contract)
- They **assigned a task** whose `defaultBy` has passed with no answer, which is `today` work: they apply the default (see `teamos/docs/tasks.md`)
- They have **schedule events** that are due
- They have **commit triggers** matching new host-repo commits at or above the current priority level (checked via the triggers adapter's `hasPendingMatches` contract — see `teamos/docs/triggers.md`)
- They have **watches** whose probe result changed since they were last woken, at or above the current priority level (checked via the watches adapter's `hasPendingObservations` contract — see `teamos/docs/watches.md`)
- There is a **memo they have not seen** at `high` (`today`) or `critical` (`pressing`) importance — see `teamos/docs/memos.md`

## Cycle Behavior

During a cycle, the agent:
1. Reviews organization context (org, memos, projects). Memos it has not seen are marked `[NEW]` / `[REVISED]`; the rest are listed by title. The member's seen mark advances when the cycle succeeds (`teamos/docs/memos.md`).
2. Processes inbox messages — reads them via MCP and calls `archive_message` for each one it has fully handled. Anything left in the inbox carries to the next cycle.
3. Performs one unit of work at the current priority
4. Updates state.md with what was accomplished
5. Maintains todos through MCP tools — `complete_todo` / `update_todo` / `add_todo`. An item another member assigned is completed with an answer, which is sent to them. The cycle prompt already lists the member's open todos and what they are waiting on from others, so `list_todos` is only needed after several mutations.

A unit of work can include:
- Maintaining TODOs or schedule
- Advancing a project by a modest increment
- Building a tool (JS/TS library) for self or team
- Asking another member for something via `assign_todo`, or sending messages via `send_message`
- Outputting artifacts to `team/data/` or `team/docs/`

## Member Communication

**Need something from someone: a task on their list** (`assign_todo`, see [docs/tasks.md](docs/tasks.md#assigned-tasks)). **Discussion, or something they should know: a message.**

Messages behave like email — `from`, `to`, `cc`, `subject`, `body`, and an optional `replyTo` back-pointer that forms a thread. Every message is stored once in `team/messages/<id>.md` with YAML frontmatter; per-member mailboxes (`inbox.json`, `sent.json`, `archives.json`) are lists of message ids.

Agents interact with messages exclusively through MCP tools — they never touch `team/messages/` or the mailbox json files directly. Every tool accepts an optional `member` argument identifying whose mailbox/todos/schedule/triggers the call operates against; when omitted, the server uses the `TEAMOS_MEMBER_NAME` set by the runner. Cycle agents never need to pass `member` explicitly — interactive sessions do. When the runner (or a dashboard chat) has set `TEAMOS_MEMBER_NAME`, `member` may only name that member — except that the clerk may work on other members' todos, events, triggers and watches (never their mailboxes) — and no call may send as a human member or a system member (a machine sender only the host writes as; see `teamos/docs/messages.md`).

| Tool | Purpose |
|---|---|
| `send_message` | Send to one or more members. `subject` required on new threads; replies may omit it and the adapter derives `Re: <parent>`. A new thread to a human member needs `ask: "fyi"`; see [docs/messages.md](docs/messages.md#asks-messages-to-a-human). |
| `supersede_message` | Send a new message that consolidates / replaces one or more earlier messages YOU sent. Predecessors are silently removed from recipient inboxes when still unread. The new `to`+`cc` must cover every recipient any predecessor reached. |
| `read_message` | Fetch any message by id. The immediate parent is inlined as `parent` (one hop); walk further back via `parent.replyTo`. |
| `list_inbox` / `list_sent` / `list_archives` | Summaries (newest first) of the member's mailboxes. `list_sent` accepts an optional `to: [<member>, ...]` filter — call it before composing to recipients you have already messaged this cycle so you can spot threads to consolidate. |
| `archive_message` / `unarchive_message` | Move a message between inbox and archives. |

Example stored message (`team/messages/2026-04-13T10-30-45.123Z-a3f2.md`):

```markdown
---
id: 2026-04-13T10-30-45.123Z-a3f2
from: alice
to: [bob, carol]
cc: [dave]
subject: Auth module review
sentAt: 2026-04-13T10:30:45.123Z
projectCode: AUTH
---
The auth module is ready for review.
```

See `teamos/docs/messages.md` for the full protocol — id format, retention policy, and the mapping to a future SMTP/IMAP backend.

## Acting as a Team Member (Interactive Mode)

If you're an interactive agent (e.g. Cursor, Claude chat) asked to "be" a team member rather than running through the automated runner, read the following files to replicate the context the runner provides:

1. **Cycle rules** — `teamos/agent-rules/cycle.md` (how to execute a cycle)
2. **System architecture** — `teamos/README.md` (this file)
3. **Organization** — `team/org.md`
4. **Memos** — `team/memos.json` (timely info for all members; your seen mark is `team/.logs/memos/<you>.json` — interactive sessions read it but don't advance it)
5. **Projects** — `team/projects.json`
6. **Team roster** — `team/members.json`
7. **Your profile** — `team/members/<you>/profile.md`
8. **Your state** — `team/members/<you>/state.md`
9. **Your TODOs** — `team/members/<you>/todo.json` (read-only; mutate via the task MCP tools — see `teamos/docs/tasks.md`)
10. **Your schedule** — `team/members/<you>/schedule.json`
11. **Your triggers** — `team/members/<you>/triggers.json` (read-only; mutate via the trigger MCP tools — see `teamos/docs/triggers.md`)
12. **Your watches** — `team/members/<you>/watched.json` (read-only; mutate via the watch MCP tools — see `teamos/docs/watches.md`)
13. **Your inbox** — ids listed in `team/members/<you>/inbox.json`, with bodies in `team/messages/<id>.md`

The runner also passes a header with the current priority level and timestamp. When working interactively, default to priority `pressing` and follow the priority levels as described above.

Depending on your interaction, you may update your state file (`state.md`) directly. TODOs and schedule must be mutated through the MCP tools — never edit `todo.json` or `schedule.json` by hand. Do not commit — let the human handle that.

## Adapters

TeamOS uses a pluggable adapter architecture. Agents always work on a local filesystem — adapters handle how messages are delivered and how state is persisted.

### Messaging Adapters

| Adapter | Flag | Description |
|---|---|---|
| `file` | `--messaging file` | File-backed master store at `team/messages/<id>.md` with per-member `inbox.json`/`sent.json`/`archives.json` id lists. Exposed to agents via an MCP server (default, and currently the only adapter). |

All adapters implement the stable MCP contract documented in `teamos/docs/messages.md`: `send_message`, `supersede_message`, `read_message`, `list_inbox`, `list_sent`, `list_archives`, `archive_message`, `unarchive_message`. A future SMTP/IMAP adapter can drop in without changing the agent contract.

### Tasks Adapters

| Adapter | Flag | Description |
|---|---|---|
| `file` | `--tasks file` | Per-member open todo list at `team/members/<name>/todo.json`. Only holds incomplete items — completion removes the item. Exposed through the same MCP server as messaging. |

All adapters implement the stable MCP contract documented in `teamos/docs/tasks.md`: `list_todos`, `add_todo`, `update_todo`, `complete_todo`, `assign_todo`, `list_assigned_todos`, `close_assigned_todo`. A future GitHub Issues / Linear / Jira adapter can drop in without changing the agent contract — agents treat ids as opaque strings.

### Schedule Adapters

| Adapter | Flag | Description |
|---|---|---|
| `file` | `--schedule file` | Per-member events at `team/members/<name>/schedule.json`. Opaque ids, recurrence descriptors, and automatic advancement of recurring events / cleanup of fired one-time events on each successful cycle. Exposed through the same MCP server as messaging and tasks. |

All adapters implement the stable MCP contract documented in `teamos/docs/schedule.md`: `list_events`, `add_event`, `update_event`, `remove_event`. The runner owns recurrence advancement (`acknowledgeDue`); agents never bump `time` by hand. A future Google Calendar / CalDAV adapter can drop in without changing the agent contract — agents treat ids as opaque strings and never own recurrence logic.

Legacy `schedule.json` files (missing ids, using the old `recurring: true` flag alongside `recurrence`) are migrated on read — the adapter allocates ids and strips the redundant flag, then persists the canonical form.

### Triggers Adapters

| Adapter | Flag | Description |
|---|---|---|
| `file` | `--triggers file` | Per-member commit subscriptions at `team/members/<name>/triggers.json`, scan state + durable match ledger at `team/.logs/triggers/<name>.json`. The adapter runs `git log <cursor>..HEAD --no-merges` in the host repo and matches each commit against every trigger's filters (path globs, author, commit-message regex). A match, once found, is recorded in the ledger and injected into every cycle prompt at the trigger's priority until the agent calls `clear_trigger_matches` — the scan cursor itself advances eagerly on each scan, independent of cycle outcome. |

All adapters implement the stable MCP contract documented in `teamos/docs/triggers.md`: `list_triggers`, `add_trigger`, `update_trigger`, `remove_trigger`, `clear_trigger_matches`. A future GitHub / GitLab webhook adapter can drop in without changing the agent contract — the contract treats ids as opaque strings and exposes no repo-specific machinery.

### Watches Adapters

| Adapter | Flag | Description |
|---|---|---|
| `file` | `--watches file` | Per-member subscriptions at `team/members/<name>/watched.json`, with the per-poll observation state kept out of the synced tree in `team/.logs/watches/<name>.json`. Between cycles the adapter runs each watch's named probe — registered by humans under `probes` in `teamos.config.json`, never supplied by the agent — and records the result. A member is woken when a probe's result *changes* (edge-triggered), at the watch's priority, subject to a per-watch cooldown. The acknowledged result advances on successful cycle completion (at-least-once semantics). |

All adapters implement the stable MCP contract documented in `teamos/docs/watches.md`: `list_watches`, `add_watch`, `remove_watch`. A future push-based adapter (an alerting system posting events) can drop in without changing the agent contract — the contract treats ids as opaque strings and never lets an agent name a command.

### Sync Adapters

| Adapter | Flag | Description |
|---|---|---|
| `git` | `--sync git` | Git add/commit/push (default). Local repo is always current; push after each cycle. |
| `s3` | `--sync s3` | S3-compatible storage (Tigris, MinIO). Pull before each pass, push after each cycle. |

All adapters expose the same interface: `pull()`, `push()`, `init()`.

### Agent Adapters

| Agent | Local dev | Hosted (container) | Auth |
|---|---|---|---|
| Claude Code CLI | Yes | Yes | `ANTHROPIC_API_KEY` env var |
| Cursor | Yes | No | Desktop IDE |
| Augment | Yes | No | Desktop IDE |

In a container, only `claude` is valid — desktop tools require a GUI.

## Configuration

Adapters can be configured via `teamos.config.json` at the project root, with CLI flags as overrides:

```json
{
  "messaging": { "adapter": "file" },
  "tasks": { "adapter": "file" },
  "schedule": { "adapter": "file" },
  "triggers": { "adapter": "file" },
  "watches": { "adapter": "file" },
  "probes": {},
  "sync": { "adapter": "git" },
  "agent": "claude",
  "model": "opus",
  "effort": "medium",
  "chat": { "agent": "claude", "env": {} }
}
```

`model` and `effort` are the run-wide defaults described under **Model and effort**. The `chat` section configures the dashboard's live chat with a member (see `teamos/docs/chat.md`). `chat.agent`, `chat.model` and `chat.effort` default to the top-level values; `chat.env` layers env vars over the inherited environment for chat spawns only, so conversation tokens can be billed to a different Claude account than the automated cycles:

```json
{
  "chat": {
    "agent": "claude",
    "env": { "CLAUDE_CODE_OAUTH_TOKEN": "$TEAMOS_CHAT_OAUTH_TOKEN" }
  }
}
```

Watch probes are registered in the same file — see `teamos/docs/watches.md` for the field reference:
```json
{
  "probes": {
    "runner-alive": {
      "description": "Exit 0 if the named runner's supervisor unit is running",
      "command": "systemctl",
      "args": ["is-active", "--quiet", "teamos-{{runner}}"],
      "params": ["runner"],
      "timeoutMs": 5000
    }
  }
}
```

For S3 sync (Tigris or MinIO):
```json
{
  "sync": {
    "adapter": "s3",
    "s3": {
      "endpoint": "https://fly.storage.tigris.dev",
      "bucket": "teamos-workspace",
      "region": "auto",
      "accessKeyId": "$AWS_ACCESS_KEY_ID",
      "secretAccessKey": "$AWS_SECRET_ACCESS_KEY"
    }
  }
}
```

Values prefixed with `$` are resolved from environment variables. Secrets should always use env vars, never be placed directly in config files.

## Cloud Deployment

TeamOS ships a generic container image (`teamos/Dockerfile`) that clones a host project from a git URL on first boot, then runs the loop with `git` sync. Nothing in the image is host-specific — every project-specific value is supplied via environment variables, so the same image deploys for any team.

### What the container does on boot

`teamos/scripts/entrypoint.sh` runs before the runner:

1. Configures git identity and (optionally) credentials from `GITHUB_TOKEN`
2. Clones `TEAMOS_REPO_URL@TEAMOS_REPO_BRANCH` into `/workspace/repo` (or pulls if already present)
3. Optionally backgrounds `code tunnel` for VSCode remote development
4. Execs `node teamos/scripts/run.mjs "$@"` with whatever args the platform passes

`HOME` is set to `/workspace` so git credentials and `code tunnel` auth persist on the volume across restarts.

### Required environment

| Variable | Required | Description |
|---|---|---|
| `TEAMOS_REPO_URL` | yes | HTTPS URL of the host project (e.g. `https://github.com/<owner>/<repo>.git`) |
| `TEAMOS_REPO_BRANCH` | no | Branch to track (default: `main`) |
| `TEAMOS_REPO_DIR` | no | Where to clone (default: `/workspace/repo`) |
| `GITHUB_TOKEN` | for private repos / push | PAT with `repo` scope; used as `x-access-token:<token>` for HTTPS auth |
| `GIT_AUTHOR_NAME` | no | Commit author (default: `teamos-runner`) |
| `GIT_AUTHOR_EMAIL` | no | Commit email (default: `runner@teamos.local`) |
| `TEAMOS_TUNNEL_NAME` | no | If set, runs `code tunnel --name <value>` in the background |
| `TEAMOS_UI_PORT` | no | If set, starts the `teamos/ui` Vite dev server on this port (bound to `0.0.0.0`). Expose via `fly proxy <port>` or a Fly HTTP service with auth in front. |
| `TEAMOS_PEER_REPOS` | no | Comma-separated list of sibling repos to shallow-clone into `dirname($TEAMOS_REPO_DIR)` so docs and agent notes that point at `../foo` resolve. Each entry may be a full git URL or a `owner/repo` shortcut (treated as `https://github.com/owner/repo.git`). Failures are warnings — they don't block the runner. Existing peers are not auto-updated; pull manually or `rm -rf` to force a fresh clone. |
| `CLAUDE_CODE_OAUTH_TOKEN` | recommended | Subscription auth for the Claude CLI (see below). Falls back to `ANTHROPIC_API_KEY` if absent. |

### Authenticating the Claude CLI

The default `claude` agent adapter spawns the Claude Code CLI as a subprocess for each member cycle. Two ways to authenticate:

- **Subscription** (Pro/Max/Team/Enterprise) — run `claude setup-token` once on a machine where you're signed in to Claude.ai. It mints a one-year OAuth token that you set as `CLAUDE_CODE_OAUTH_TOKEN`. Cycles bill against your subscription rather than API rates. Note: `--bare` mode does not honor this token; teamos's adapter does not use `--bare`.
- **API key** — set `ANTHROPIC_API_KEY` instead. Bills per-token at API rates.

Token expires after one year — set a reminder to re-run `claude setup-token` and update the secret.

### Quick deploy to Fly.io

```bash
# 1. From your host project root, copy the template fly.toml.
cp teamos/fly.toml ./fly.toml
# Edit fly.toml: set `app = "<your-unique-name>"` and set TEAMOS_REPO_URL.

# 2. Create app + volume.
fly apps create <your-unique-name>
fly volumes create teamos_workspace --size 2

# 3. Set secrets.
fly secrets set \
  CLAUDE_CODE_OAUTH_TOKEN="<token from `claude setup-token`>" \
  GITHUB_TOKEN="<github PAT>"

# 4. Deploy.
fly deploy
```

The runner starts in loop mode with `--sync git --push` by default. Logs from each member cycle land in `/workspace/repo/team/.logs/` on the volume.

### VSCode remote development

To attach VSCode (or vscode.dev in a browser) to the running pod:

1. Set `TEAMOS_TUNNEL_NAME = "<unique-name>"` in `[env]` and redeploy.
2. One-time auth: `fly ssh console`, then inside the machine:
   ```sh
   pkill -f 'code tunnel' || true   # stop the failing background tunnel
   code tunnel user login           # device-code flow, opens a github.com URL
   ```
   Auth is written to `/workspace/.vscode-cli/` and survives restarts. Restart the machine (`fly machine restart`) and the entrypoint will start the tunnel cleanly.
3. Connect from VSCode: install the "Remote - Tunnels" extension, sign in with the same GitHub account, pick `<unique-name>` from the tunnel list.

The tunnel is outbound-only — no Fly ports need to be exposed.

### Alternative: S3 sync instead of git

For setups where you'd rather sync the workspace to object storage than commit it back to git, swap the runner args:

```toml
# fly.toml — override the default CMD
[processes]
  app = "teamos-entrypoint --sync s3 --messaging file"
```

Then add S3 settings to the host project's `teamos.config.json` and provide `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` as secrets. Tigris (Fly's S3-compatible storage) and MinIO are both supported — see the **Adapters** section.

### Local dev with MinIO

```bash
# Start MinIO (one-time)
minio server ./minio-data --console-address ":9001"

# Run against local MinIO
node teamos/scripts/run.mjs --sync s3 --messaging file
```

Or just use the default git sync — zero additional dependencies:

```bash
node teamos/scripts/run.mjs
```

### Container architecture

```
┌──────────────────────────────────────────────────┐
│  Runner Process (Node.js)                        │
│                                                  │
│  ┌────────────┐  ┌────────────┐  ┌────────────┐  │
│  │ Scheduler  │  │   Cycle    │  │Maintenance │  │
│  │            │→ │  Executor  │→ │  & Clerk   │  │
│  └────────────┘  └─────┬──────┘  └────────────┘  │
│                        │                         │
│              ┌─────────┼─────────┐               │
│              ▼         ▼         ▼               │
│        ┌──────────┐ ┌──────┐ ┌──────────┐        │
│        │Messaging │ │Agent │ │  Sync    │        │
│        │ Adapter  │ │Adapter│ │ Adapter  │        │
│        └────┬─────┘ └──┬───┘ └────┬─────┘        │
│             │          │          │               │
└─────────────┼──────────┼──────────┼───────────────┘
              │          │          │
         Files /      Claude /   Tigris /
         MCP          Cursor     Git
```

Agents always see a local filesystem. The sync adapter handles durability *around* the cycle — pull before, push after — so the agent never knows it's running in a container.

## Design Philosophy

- **Priority-weighted** — Higher-priority work receives proportionally more cycles, while lower priorities are guaranteed fair access
- **Right-sized cycles** — Each cycle does a modest amount of work to maintain continuity without overrunning context windows
- **Modular adapters** — Messaging, sync, and agent concerns are pluggable; the same runner works locally or in the cloud
- **Agent-owned changes** — The agent modifies files freely; the runner handles sync
- **Commit per member** — Clean history for human review between runs
- **Clerk cleanup** — Automated housekeeping after each pass (archiving, fixing inconsistencies)

## Web Dashboard

TeamOS includes a web dashboard for viewing team status, member details, inboxes, todos and agent logs, sending messages, and posting, editing and archiving memos.

### Running the Dashboard

```bash
cd teamos/ui
npm install
npm run dev
```

The dashboard starts on `http://localhost:3003` by default.

### My tasks

**My tasks** in the navigation bar is what the team needs from you, plus your own list; the badge counts it. Each question shows who asked, what they will do if you don't answer, and when. **Answer** sends your reply to whoever asked and closes it; **Chat about this** opens a chat with them about it. See `teamos/docs/tasks.md`.

### Messages view

A member's **Messages** tab is a threaded mail reader, not a flat list. The
protocol stores threads as backward `replyTo` chains with no thread object
(see `teamos/docs/messages.md`), which is right for agents and unreadable for
people — a working inbox is ninety rows of `Re: ...` whose parents sit in
`sent.json` or `archives.json`. The dashboard resolves that shape at read time:

- **One subject, one row.** Chains are walked back through the master store —
  ancestors are pulled in even when they live in none of *your* mailboxes, and
  shown greyed as context — then chains sharing a root subject fold into one
  conversation. Nate's 91-message inbox reads as 38 conversations.
- **Inbox / Sent / Archived / All** filter the same conversation list; the chip
  counts are conversations, the tab badge is unhandled inbox messages. A
  conversation you sent *and* received in appears in both, whole either way.
- **The reply tree is the reading order.** Replies indent under what they
  answer; a collapsed row shows sender, your role (`to you` / `cc you` /
  `you sent`), and either a body snippet or — when a reply renamed the subject
  mid-thread — the new subject in italics. The newest message opens by default,
  as does unhandled inbox mail while there is little enough of it to still read
  as a thread.
- **Superseded messages** stay visible in-thread with their marker rather than
  vanishing; `supersedes` / `supersededBy` are rendered as badges.

On a human member's tab, FYI messages from the last 14 days sit above the mailbox
in a collapsed digest. **Chat about this** on a message opens a chat with its sender.

Archive, unarchive, delete, reply and reply-all act on a single message;
**Archive thread** clears every unhandled message in the conversation at once.
Deep links (`#/member/<name>?msg=<id>`) select the containing conversation and
scroll to that message.

Grouping is served by `GET /api/members/:name/threads` and bodies by
`POST /api/messages/batch` — both dashboard-only views over the same adapter,
adding nothing to the agent-facing contract.

### Member dashboards

A member's **Dashboard** tab, first when it has one, is the page it built to show how its long-running work stands: project cards with status and next step, meters, charts, lists, and components of its own. Its headline and status also show on the member's card on the home page. Members change theirs with the tools `get_dashboard`, `set_dashboard`, `set_panel` and `remove_panel`; the page itself is display only.

Live data comes from feeds: scripts the member wrote, run by the dashboard's server with the same user, directory and environment as a chat with that member, or data files that something outside teamos writes to `team/.logs/dashboards/<name>/`. A member's own components are drawn in a sandboxed frame that can't reach the API or load anything from the network. `teamos/docs/dashboards.md` has the panel types, the file formats and the security notes.

### Chat with a member

A member's **Chat** tab holds a live conversation with that member. Starting a chat spawns a fresh agent with the same context and the same tools a cycle gets — profile, state, todos, schedule, inbox, MCP servers — minus the "do a unit of work now" framing. It does **not** attach to a running cycle, and it does not defer one: scheduled cycles keep their cadence while a chat is open, and the pane's mid-cycle banner is informational, not a wait.

A chat instance can act on what the conversation decides. Two instances of one member can write at once safely enough: Claude's file tools already reject a write to a file that changed since it was read, which covers `state.md` and `profile.md`, and every change to the JSON files made through the tools or the dashboard holds a lock. When a cycle of that member finishes mid-chat the pane says so, and the next turn's prompt lists what changed so the member re-reads instead of answering from a stale picture. Ending a chat still files the whole transcript to the member's inbox — as the record, not as a work queue. `teamos/docs/chat.md` has the full design, the residual (semantic) risk, the account configuration, and the failure modes.

Because chat spawns agent processes, the dashboard's binding is now load-bearing: keep the port on a tailnet or behind the auth proxy, never on a public interface. See **Authentication** below and `teamos/docs/auth.md`.

### Notes to a running agent

While a member is in a cycle, its page has a **Send to running agent** box. A note sent there reaches the agent in the middle of that cycle, after its current tool call, and the box shows whether it was delivered. From the host, `node teamos/scripts/note.mjs <Member> "<text>"` does the same. See `teamos/docs/running-notes.md` for when an agent sees a note and who can write one.

### Logs view

A member's **Logs** tab reads that member's agent logs from `team/.logs/` — every cycle (`<Member>.<priority>.<ts>.log`) and every dashboard chat (`.logs/chat/<Member>.<session>.log`), newest first. Each row shows when it started, the priority (or `chat`), agent time and cost summed from the `[RESULT …]` lines, size, and how it ended: `exit N` from the runner's closing line, `running` while the cycle's `.prompt.md` sibling exists and the log is still growing, or `no exit` for a run whose runner was killed before it could write one. Clerk and maintenance logs belong to no member and are not listed.

Opening a log shows its last 128 KB, with **Load earlier** paging back through the rest. `[ASSISTANT]` prose, tool calls and their output, and the closing result and exit lines are styled apart, and runs of thinking dots fold into one `thinking ×N` marker. A running log is followed live: the pane polls for the bytes appended since its last read every few seconds and stays pinned to the bottom unless you have scrolled up.

The endpoints are read-only — `GET /api/members/:name/logs` and `GET /api/members/:name/logs/:file` (`?tail=N`, `?from=A&to=B`, or `?from=A` to follow) — and strict about names: the member and file must each be a single segment matching the log naming pattern, and the resolved path must be a regular file inside `.logs/`, so neither a crafted name nor a symlink reaches anything else. See `teamos/scripts/lib/logs.mjs`.

### Identity ("Me")

On first launch, the dashboard prompts you to select your identity from the member list. This determines:
- The default **From** field when composing messages
- Visual indicators showing which member is "you" in the team grid and detail views

Your identity is stored in the browser's localStorage and can be changed anytime via the dropdown in the navigation bar.

### Configuration

The dashboard auto-discovers the `team/` directory by resolving `../../` from the `teamos/ui/` directory (which maps to the host project root for all installation modes). Override this by setting the `TEAMOS_PROJECT_ROOT` environment variable:

```bash
TEAMOS_PROJECT_ROOT=/path/to/project npm run dev
```

The dashboard reads `teamos.config.json` at startup and instantiates the configured messaging adapter, so inbox views, compose, reply, archive, and delete all flow through the same adapter the runner uses. Archive moves a message id from `inbox.json` to `archives.json` — the master store at `team/messages/<id>.md` holds the single copy of the body.

If a `tickets/` directory exists at the project root (e.g. from a ticket management system like tess), the dashboard displays a ticket pipeline summary. This feature is optional and hidden when no tickets directory is found.

### Authentication

The dashboard picks its "Me" identity from one of two sources:

1. **A trusted proxy header** (Cloudflare Access, Tailscale Serve, oauth2-proxy, Fly OIDC) — only honored when `auth.trustProxy: true` is set in `teamos.config.json`. The header value is looked up against an `email` field on each entry in `team/members.json` and the matched member becomes a locked identity the client can't change.
2. **Local selection** — the existing localStorage picker. Used when no header is present (or when `trustProxy` is off, which is the default).

This lets the same dashboard run on your desktop *and* behind a cloud auth proxy without code changes — just flip `trustProxy` and set `identityHeaders`.

```json
{
  "auth": {
    "trustProxy": false,
    "identityHeaders": [
      "cf-access-authenticated-user-email",
      "x-forwarded-email",
      "x-auth-request-email",
      "tailscale-user-login"
    ]
  }
}
```

Default is `trustProxy: false`, so localhost dev is safe — header spoofing has no effect. When you enable it, make sure the dashboard port is only reachable through the proxy (private network, Tailscale interface, loopback). See `teamos/docs/auth.md` for the full protocol, threat model, and deployment recipes.

## Removing TeamOS

```bash
node teamos/scripts/detach.mjs
```

This removes teamos-created artifacts (agent rule files, symlinks, gitignore entries) but never touches the `team/` workspace data.
