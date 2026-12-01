# rearview: design

rearview is a Claude Code mod and a Pi extension. It streams the output of each background shell and subagent of the current session into one log in the band above the prompt, updated while they run. It saves opening `/tasks` or a second terminal.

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
- `$.session.messages({ agentId, last: 40 })` gives the subagent's own rows. Each assistant row's `toolUses` becomes one stream row, `Tool arg` (`Bash npm test`, `Read src/a.ts`), the tool name bold in its colour. Its prose stays out: the rows are tool calls only. Each tool_use_id is logged once.
- This needs no JSONL parsing and no output file. The handover's plan to parse the agent's `.output` JSONL is dropped.

### Reading the transcript cheaply

- First tick: `$.session.messages({ last: 4096 })`, so tasks started before the mod loaded show too.
- Later ticks: `$.session.messages({ after: <last uuid> })`.
- `{ deny }` (the row is gone after a compaction or `/clear`): read `{ last: 4096 }` again.

### Tailing a file

- Every tick, `$.fs.stat(path)`. Read only `[seen, size)`. On the first read take at most the last 64 KiB.
- A size below `seen` means the file was truncated: start from 0.
- Keep a partial last line until its newline arrives; each complete line becomes a stream row. The partial line goes out with the end row.
- A read over 4 MiB is split into ranges.
- Strip ANSI escapes and `\r` progress overwrites (keep the text after the last `\r` of a line).

## Claude Code: the stream

- The stream is a row of the `AbovePrompt` band (`ui.render` on `{ component: 'AbovePrompt' }`). `/rearview` turns it on and off (`$.state` atom `isOn`, off by default). Off, or while `hasSurvey`, the hook passes.
- An `AbovePromptList` hook moves rearview's row last. The band is shared with other mods (pullywog, hairline), and a rewrite may only reorder the rows it was handed.
- Rows: a dim dashed rule (`╌`) across the full width, the title row (`rearview`, the sources in their colours), then the newest `rows` entries (default 10), never more than `maxRows - 2`. Each row is `HH:MM:SS.mmm`, the source tag, the line, cut to `bodyColumns`.
- The time is when rearview first read the line: output files carry no times.
- Levels: `DBG`/`DEBUG`, `INF`/`INFO`, `WRN`/`WARN`/`WARNING`, `ERR`/`ERROR`, `CRT`/`CRIT`/`CRITICAL`/`FATAL`, a word of its own. A bare word counts only in capitals; a marked one in any case: `[warn]`, `level=error`, `error:` at the line's start. Only the word takes the colour, bold, from theme keys: inactive, success, warning, error, inverse error.
- A task's end is one dim row: `── <command> exited <code> after <age> ──`, or `done`/`failed`/`killed` when the code is 0 or unknown. The code comes from the notification's summary.
- A finished task's source stays in the title row 30 s, then leaves. No source: `No background tasks.`
- Collapsed (`isCollapsed`), the tree is not on screen: `$.ui.status` takes the ticker, `rearview <time> <tag> <line> · 2 ERR 1 CRT`. Expanded or off, the status is cleared.
- Paused (the band scrolled up) is not built. The band does report `scroll.offset`, but rearview never draws more than `maxRows` rows, so its row never scrolls and the offset stays 0. With nothing to pause, the title row shows no `● follow` either.
- Foreground Bash: the 2.1.333 mod API sends no live output of a foreground call (`ToolProgress` carries only the ctrl+b hint), and a `tool.call` or `tool.run` hook on Bash is forbidden. So rearview logs the call when its tool_result reaches the transcript: one source `fg:<tool_use_id>`, the last 20 lines of `stdout` then `stderr` (the result text when the record is absent), then the end row. `Exit code N` in the text gives the code. Transcript rows carry no times, so the end row names no age. Calls moved to the background (`run_in_background`, a start line, `backgroundTaskId`) stay out. The logged IDs live in the `$.state` atom `foreground` (newest 200), so a reload logs none twice.
- Buffer: the newest 200 entries across all sources (`$.state` atom `log`).
- Timer: `$.clock.every(pollMs)`, default 1500. An atom write redraws the band.
- State the drawing reads goes in `$.state` atoms with a `shape` tag (a hot reload keeps `$.state` and drops module variables). Declare them in `types/index.d.ts`.

## Pi

Pi 1.6.0 has no background shells and no subagents. Its README says it "skips features like sub-agents and plan mode". Its bash tool has no background mode.

Pi does stream running tool output: `tool_execution_start`, `tool_execution_update` (`partialResult`) and `tool_execution_end`, interleaved across tools in parallel tool mode. The Pi extension draws the same stream for the tool calls: a widget above the editor (`ctx.ui.setWidget`). A bash partial result holds the whole output from its first line, cut to its last 2,000 lines or 50 KB; `details.truncation` then gives `totalLines` and `outputLines`. The extension counts the lines it logged and logs only those past that count. The final result logs only for a tool that sent partial results, and its `Command exited with code N` gives the end row's exit code. `/rearview` shows the widget and a second `/rearview` hides it; idle, it shows `No background tasks.` Pi has no band to collapse, so no ticker.

Pi subagents come from extensions. A tool call whose partial result carries `details.results` (the `subagent` tool of Pi's `examples/extensions/subagent`, which streams `makeDetails([currentResult])` through `onUpdate`) logs one source per result: tag the agent's name, title the task's first line, rows its new `toolCall` parts as `tool arg`, and its last assistant text as a `handback:` row. `pending` and `running` show as running, `completed` as done, `failed` as failed, `aborted` as killed.

The AGENTS.md parity rule names the missing host API: Pi 1.6.0 has no background task list and no subagent API.

## Names

The names are in `AGENTS.md`.

## Open items

- Windows: the paths come from the transcript, so no Windows path code is needed. Check on the laptop that the start line names a path `$.fs` reads.
- Remote sessions (`isWorkspaceRemote`): the output file lives on the other machine. Show the source with no rows.
