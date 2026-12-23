# Notes to a Running Agent

A cycle can run for an hour, and nothing in a mailbox reaches the agent until its next one. A **note** does: a short message from a person that the agent sees in the middle of the cycle it is in, usually right after its current tool call.

Use one to steer or stop work in hand ("wrap up", "skip the tests, they're broken on main"). For anything that can wait, send a message.

## Sending one

- **Dashboard**: a member's page has a *Send to running agent* box while that member is in a cycle, with each note's status under it.
- **Command line**, for whoever runs the host:

```sh
node teamos/scripts/note.mjs Ada "Wrap up and commit what you have"
node teamos/scripts/note.mjs Ada --as Nate --wrap-up - < note.txt
node teamos/scripts/note.mjs Ada          # status of the current or last cycle's notes
```

It sends as `Admin` unless `--as` names someone else, and finds the team through `TEAMOS_TEAM_DIR` or `./team`. A note is at most 2,000 characters, from a human member. Only `claude` cycles take notes; chats, the clerk and other agents don't.

## When the agent sees it

| The agent is… | It sees the note… |
|---|---|
| calling tools | after the current call, whether it succeeds or fails |
| in a long command | when the command ends. Nothing can interrupt it |
| writing its last reply | as it finishes; it then carries on with the note in hand |
| waiting for sub-agents in the background | within a second |
| waiting for a sub-agent in the foreground | when the sub-agent returns |

In the last case, tick **ask them to finish early** (`--wrap-up`). After five seconds each working sub-agent is asked once, after its next tool call, to finish its step and return. It isn't shown the note, and it is a request: sub-agents are told when they start that one may come, because without that they often ignored it. Leave this off when the note isn't worth cutting their work short.

A sub-agent is never given the note itself: it would act on it, and the main agent rightly doesn't trust a report that says "Nate told me…".

At most six notes in a cycle can wake an agent that is finishing or waiting. Claude Code drops them after eight in a row, so later ones wait for the next tool call.

## What the statuses mean

- **waiting**: not seen yet.
- **delivered**: handed to the agent, at the time shown. It isn't proof that the agent did what it says.
- **not delivered**: the cycle ended first. The note is never passed on to a later cycle. The page shows it for an hour.

Each is also in the cycle's log as a `[NOTE]` block.

## Who can write one

The API and the script accept only human members as senders, and agents have no tool for sending notes. **That is a convention, not a barrier.** Members run with full permissions as the same user as the runner, so one could write a file into another's `pending/` folder, run `note.mjs --as Nate`, or post to the dashboard, which has no login of its own. This is as true of messages, tasks and every other file in `team/`. What there is:

- Nothing tells agents to do it, and the cycle rules say not to.
- A note leaves a trace: the sender's name, the text and the time stay in `team/.logs/notes/` and in the log of the cycle that got it. The name is whatever the writer put there.
- A web page or a member's dashboard component can't send one through a visitor's browser (the dashboard refuses cross-site writes).

So treat a note like a message: enough for steering work, not proof of who asked for something risky.

## How it works

Code: `scripts/lib/notes/store.mjs` (files), `scripts/lib/notes/hook.mjs` (hook), `noteHookSettings` in `scripts/lib/agents/claude.mjs`.

Each cycle has a folder, `team/.logs/notes/<Member>.<priority>.<ts>/`, named after its log and removed at the end if it got no notes. A note is a file in `pending/`. Taking it is a rename into `taken/`, so only one process can have it, and a note can't reach another run. It is delivered at most once: if the agent dies in the moment after, the note counts as delivered.

The runner passes Claude Code hooks with `--settings`, beside whatever hooks the project has:

- **After every tool call** (`PostToolUse`, `PostToolUseFailure`) and **on `Stop`**, a shell one-liner looks for a file in `pending/` and starts node only if there is one. A sub-agent's calls fire these too, with an `agent_id`, and are turned away.
- **When a sub-agent starts** (`SubagentStart`), a fixed notice says what a request to finish early looks like.
- **On `Stop` with sub-agents still running**, an `asyncRewake` hook stays beside the agent, looks twice a second, and wakes it by exiting with 2.

Every error in a hook ends in exit 0 and no output.

The waiting hook has a side effect to know about before changing any of this (Claude Code 2.1.354). While it runs, Claude Code holds back the news that a sub-agent has finished. So the runner, which sees each task end in the output stream, writes the id to `ended` and the hook lets go. Claude Code then prints its `result` *before* the agent's closing turn instead of after. The runner used to end the cycle at the first `result`; when one comes straight after a sub-agent's end it now waits up to ten seconds for another turn. The hook doesn't wait for a shell left running in the background, such as a server: Claude Code doesn't either, and the cycle would hang on it. It also gives up when the log has been quiet for eight minutes, before the runner's own ten-minute limit.
