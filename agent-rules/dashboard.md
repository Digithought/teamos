# Your Dashboard

Read this when you build or reshape your dashboard. For a routine update, `set_panel` is all you need.

Your dashboard is the page the human opens to see how your work stands. They look at it for a few seconds, often on a phone, and know nothing about the details. It should answer, in this order: is anything wrong, what are you working on, and what comes next.

## Build it

1. Call `get_dashboard()` to see what is there.
2. Give each long-running piece of work a `project` panel: status, stage, one or two plain sentences, the next step.
3. Add an indicator only if the human would act on it or ask you about it. Have a feed keep it up to date, so that you don't have to.
4. Write the headline: one line saying how things stand.
5. Call `get_dashboard()` again and clear anything under `problems`.

```
set_panel({ id: "importer", type: "project", title: "Importer", status: "watch", stage: "In review",
	summary: "Reads the old format. Works on every sample but one.", next: "Decide whether to support that one" })
set_dashboard({ headline: "Importer nearly done; one format question open", status: "watch",
	layout: [{ panels: ["importer"] }, { title: "Checks", panels: ["builds"] }] })
```

The panel types, their props, feeds and components are in `teamos/docs/dashboards.md`. The layout is yours to choose. Use a built-in panel where one fits, and write a component only when none does.

## Keep it true

- **Update it in the cycle that changes the picture.** One panel, one `set_panel` call. You don't need to read the others.
- **Never spend a cycle only on it**, apart from the task that asks you to build it.
- **Don't send messages for routine status.** The page is where that goes. If you need a decision, put it on their list with `assign_todo`; a panel is not a question.
- **Remove what is finished.** Mark a project `done`, and take it off once the human has had time to see it.
- **Statuses are honest.** `ok`: nothing needed. `watch`: could go wrong, or you can't tell. `trouble`: is wrong now. If everything is always `ok`, the page is no use.
- A panel you wrote by hand is marked out of date after 7 days without a change. If it is still true, save it again when you next touch that work; if nobody needs it, remove it.

## Feeds

- A feed runs with your own access, each time somebody looks and its data has aged. Make it quick (it is stopped after 20 seconds), and make it **only read**: it must not send, change or start anything.
- **Never print a secret**: no tokens, no `.env` contents, no whole environment, no raw error text that might hold one. Print only the fields the panel shows.
- Run it once yourself before you use it, and set its `refresh` to how often the answer really changes.

## Not your notes

`state.md` is your private working memory, and the dashboard is the human's view. Don't copy one into the other: what you need in order to work goes in `state.md`, and what the human needs in order to know goes here, in plain words.
