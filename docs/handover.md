# rearview: design

rearview is a Claude Code mod and a Pi extension. It adds a pane beside the chat with the last lines of output from each background shell and subagent of the current session, updated while they run. It saves opening `/tasks` or a second terminal.

## Sources

- Mod API: the types Claude Code 2.1.333 writes to `.claude-plugin/types/claude-code/index.d.ts` (about 31,000 lines). Grep them for a name.
- Pi: `@earendil-works/pi-coding-agent` 1.6.0, `docs/extensions.md`.
- Layout, CI and release: accodev/hairline and accodev/pullywog.

## The three open questions, answered

| Question | Answer | Source |
|---|---|---|
| Can a mod list a folder? | Yes: `$.fs.list(path)` returns `{ name, kind, size, mtimeMs, isLink }` per entry. | `fs.list` in the types |
| Can a mod read part of a file? | Yes: `$.fs.read(path, { offset, length })`, 4 MiB per call. `$.fs.stat(path).size` gives the length. | `fs.read` in the types, its third example tails a log |
| Does `$.session` expose the session ID? | Yes: `$.session.id()`. `$.session.info()` adds `transcriptPath` and `scratchpadDir`. | `session.id`, `session.info` |

Whether `$.fs` reaches `/tmp/claude-<uid>/` from the mod is checked in a live session. The Bash sandbox applies to Bash commands; `$.fs` runs in the engine and only `fs.*` hooks limit it.

## Claude Code: where each task comes from

rearview does not build the task folder path itself. It reads every path from text Claude Code already writes to the transcript, so the uid and the project slug never enter the code.

### Background shells

1. Start. A Bash tool result in `$.session.messages()` whose text matches:
   `Command running in background with ID: <id>. Output is being written to: <path>.output.`
   A command moved with Ctrl+B has `backgroundedByUser` and `backgroundTaskId` on its structured `result`; its text names the path the same way (check live; the regex keys on `with ID: <id>` and `written to: <path>`).
2. End. A user message whose text holds a task notification:
   ```
   <task-notification>
   <task-id>btlb50s1a</task-id>
   <tool-use-id>toolu_...</tool-use-id>
   <output-file>/tmp/claude-1001/<slug>/<session>/tasks/btlb50s1a.output</output-file>
   <status>completed</status>
   <summary>Background command "..." completed (exit code 0)</summary>
   </task-notification>
   ```
   `status` is `completed`, `failed` or `killed`. Seen on this PC with 2.1.333.
3. Output. The `.output` file holds stdout and stderr as plain text.

Both text formats are undocumented and can change in any release. They live in one parser module with its own tests: `parseStart(text)` and `parseNotification(text)`.

Do not hook `tool.call` or `tool.run` on Bash. The types say a hook that may match a tool "turns off for that tool what would carry its output past the hook: the move to the background". A Bash hook would break Ctrl+B and `run_in_background` for the user.

### Subagents

- `$.agent.list()` gives each subagent with `id`, `description`, `type`, `status`, `taskStatus`, `label`, `startTime`. Show those with `taskStatus` `running` (and `pending`).
- `$.session.messages({ agentId, last: max(20, agentLines * 3) })` gives the subagent's own rows. Each assistant row's `toolUses` becomes one line, `Tool arg` (`Bash npm test`, `Read src/a.ts`). Its prose stays out: the tail is tool calls only. Keep the last 5.
- This needs no JSONL parsing and no output file. The handover's plan to parse the agent's `.output` JSONL is dropped.

### Reading the transcript cheaply

- First tick: `$.session.messages({ last: 4096 })`, so tasks started before the mod loaded show too.
- Later ticks: `$.session.messages({ after: <last uuid> })`.
- `{ deny }` (the row is gone after a compaction or `/clear`): read `{ last: 4096 }` again.

### Tailing a file

- Every tick, `$.fs.stat(path)`. Read only `[seen, size)`. On the first read take at most the last 64 KiB.
- A size below `seen` means the file was truncated: start from 0.
- Keep a partial last line until its newline arrives, then keep the last N complete lines plus the partial one.
- A read over 4 MiB is split into ranges.
- Strip ANSI escapes and `\r` progress overwrites (keep the text after the last `\r` of a line).

## Claude Code: the pane

- Pane id `rearview`, title `Rearview`. `/rearview` opens it; it never opens by itself. Setting `layout` picks `cards` or `rail` (`claude/pane.ts`).
- Timer: `$.clock.every(pollMs)`, default 1500. `$.ui.invalidate('ui.render')` only when a line changed.
- Each task: a header with kind (`bash` or the agent type), ID or description, and age (`12s`, `3m 5s`, `1h 2m`), then its last lines: 10 for a shell (`bashLines`), 5 for a subagent (`agentLines`). Lines are cut to the pane's `bodyColumns`.
- A finished task stays 30 s, dim, with its non-zero exit code (`exit 1`, from the notification's summary) or its status (`done`, `failed`, `killed`), then leaves.
- At most 10 tasks, running ones first, then the newest, drawn in start order; the rest show as one dim `+N more` row. The pane scrolls, so it has no row cap. Pi caps its widget at 40 rows too.
- No task: the pane shows one dim line, `No background tasks.`
- State the drawing reads goes in `$.state` atoms with a `shape` tag (a hot reload keeps `$.state` and drops module variables). Declare them in `types/index.d.ts`.

## Pi

Pi 1.6.0 has no background shells and no subagents. Its README says it "skips features like sub-agents and plan mode". Its bash tool has no background mode.

Pi does stream running tool output: `tool_execution_start`, `tool_execution_update` (`partialResult`) and `tool_execution_end`, interleaved across tools in parallel tool mode. The Pi extension shows the same panel for the tool calls that are running: a widget above the editor (`ctx.ui.setWidget`) with each call's header (tool, first argument, age) and its last 10 lines. `/rearview` shows the widget and a second `/rearview` hides it; idle, it shows `No background tasks.`

Pi subagents come from extensions. A tool call whose partial result carries `details.results` (the `subagent` tool of Pi's `examples/extensions/subagent`, which streams `makeDetails([currentResult])` through `onUpdate`) shows one task per result: kind the agent's name, title the task's first line, tail its `toolCall` parts as `tool arg`. `pending` and `running` show as running, `completed` as done, `failed` as failed, `aborted` as killed.

The AGENTS.md parity rule names the missing host API: Pi 1.6.0 has no background task list and no subagent API.

## Names

| Name | What it is |
|---|---|
| pane | rearview's panel beside the chat (Claude Code) or the widget above the editor (Pi) |
| task | one background shell or subagent (Claude Code), or one running tool call (Pi) |
| header | a task's first row: kind, ID or description, age, status |
| tail | a task's last lines under its header |
| start line | the tool result text that names a background shell's ID and output file |
| notification | the `<task-notification>` user message that ends a background shell |
| linger | the 30 s a finished task stays, dim |

## Open items

- Windows: the paths come from the transcript, so no Windows path code is needed. Check on the laptop that the start line names a path `$.fs` reads.
- Remote sessions (`isWorkspaceRemote`): the output file lives on the other machine. Show the header without a tail.
