<!-- teamos -->
## TeamOS

This project uses [TeamOS](teamos/README.md) for AI team orchestration. The team workspace is in [team/](team/). See [teamos/agent-rules/cycle.md](teamos/agent-rules/cycle.md) for member cycle rules. When you need something from a member, put a task on their list with `assign_todo` (one standalone, context-rooted request; for a human also a `default` and `defaultBy`, since silence means the default goes ahead). `urgent: true` on it pages the human's phone: only when the fix needs them and waiting would cause real harm. A new message thread to a human must carry `ask: "fyi"`; replies need none. See [teamos/docs/tasks.md](teamos/docs/tasks.md#assigned-tasks).
