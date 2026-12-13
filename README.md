# rearview

[![npm](https://img.shields.io/npm/v/@accodev/rearview)](https://www.npmjs.com/package/@accodev/rearview)
[![ci](https://github.com/accodev/rearview/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/accodev/rearview/actions/workflows/ci.yml)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/accodev/rearview/badge)](https://scorecard.dev/viewer/?uri=github.com/accodev/rearview)
[![license](https://img.shields.io/github/license/accodev/rearview)](LICENSE)

rearview streams the output of every background shell and subagent of your session into one log above the prompt, updated while they run. You no longer open `/tasks` or a second terminal to see what a background job prints. It works in Claude Code and in Pi.

![The stream above the prompt](https://raw.githubusercontent.com/accodev/rearview/screenshots/stream-following.png)

## How it works

`/rearview` turns the stream on, and a second `/rearview` turns it off. It is off when a session starts. With nothing running it shows `No background tasks.`

The stream is one merged log, in the order rearview read the lines. Each row has three columns:

- The time rearview first read the line, `14:32:07.009`. Output files carry no times of their own.
- The source tag: `dev` for `npm run dev`, `test` for `npm test`, the agent type (`Explore`) for a subagent. Its colour is its kind's (background shell, foreground Bash call, subagent, handback) from your theme; tasks of one kind take plain, bold, then dim.
- The line. A level word in it is bold in your theme's colour, and only that word: `DBG` dim, `INF` success, `WRN` warning, `ERR` error, `CRT` inverse error. rearview finds `DEBUG`, `INFO`, `WARN`, `WARNING`, `ERROR`, `CRIT`, `CRITICAL` and `FATAL` too. A bare word counts only in capitals, so `No error found` stays plain; a marked one counts in any case: `[warn]`, `level=error`, or `error:` at the start of the line.

Other words light up too, only the word: `error`, `failed`, `failure`, `FAILURE`, `FAIL`, `FAILED`, `ERR!`, `✗`, a word ending in `Error` (`AssertionError`) and `TS2322`-style codes red; `warn`, `warning`, `deprecated` yellow; `✓`, `PASS`, `passed`, `ready`, `success`, `succeeded`, `SUCCESS`, `SUCCESSFUL` green; durations such as `84ms` or `1.2s` dim; URLs underlined. The red, yellow and green words are bold. A match is a whole word outside paths and flags: `errorHandler`, `src/utils/warn.ts`, `--fail-on-warn` and `1920×1080` stay plain; `3 passed/1 failed` marks both words.

A foreground Bash call shows too. In Claude Code it logs its last 20 lines and its end row once it ends, since the mod API sends no live output of a foreground call; the end row then names no age. In Pi it streams live like any tool call.

A subagent's rows are its tool calls only, such as `Read src/auth/token.ts`, the tool name bold in its colour. Its prose stays out; its final report gets one row, `handback: <first line>`.

Code lines take syntax colours: keywords, strings, numbers, type names, comments, and `+`/`-` in a diff. The language comes from the command (`cat src/a.ts`, `git diff`) or the line's shape (a Python traceback, a C# stack frame, a Go panic, JSON, SQL). TS/JS, Python, C#, Go, Rust, Java, SQL, JSON and shell. Other lines get the highlight words only. A task's end is one dim row: `── npm run build exited 1 after 6s ──`, with the exit code only when it is not 0, else `done`, `failed` or `killed`.

A dim dashed rule (`╌`) runs across the full width above the title row. The title row says `rearview` and lists the sources in their colours. A source stays in the list 30 seconds after its task ends.

In Claude Code the stream is a row of the band above the prompt. Other mods draw rows there too: rearview moves its row under theirs and keeps theirs in their order. When you collapse the band (`[-]`, ctrl+x ctrl+a), the newest line and the error count go to the status line:

![The band collapsed, the newest line in the status line](https://raw.githubusercontent.com/accodev/rearview/screenshots/stream-collapsed.png)

rearview reads each output file's path from the transcript text Claude Code writes, so it needs no path of its own. It hooks no tool call, so background shells and Ctrl+B keep working.

Pi 1.6.0 has no background shells and no subagents of its own. There the stream sits above the editor and logs each tool call's output. A `subagent` tool call of the Pi example extension (`examples/extensions/subagent`) logs as one source per subagent, with its tool calls as rows. Pi has no band to collapse, so it has no status-line ticker.

## Install

### Claude Code

```sh
/plugin install rearview --marketplace accodev/rearview
```

Run `/reload-plugins` to load it. It needs Claude Code 2.1.333 or later.

### Pi

```sh
pi install npm:@accodev/rearview
```

Run `/reload` to load it.

## Settings

| Option | Default | Effect |
|---|---|---|
| `rows` | `10` | Log rows under the title row, 1 to 50. In Claude Code, never more than the band's height allows. |
| `pollMs` | `1500` | How often the stream reads the transcript and the output files, in milliseconds. Claude Code only. |

rearview keeps the newest 200 rows across all sources.

In Claude Code, set them in `/plugin`, or from the shell:

```sh
echo '{"rows": 5}' | claude plugin configure rearview@rearview --values-stdin
```

In Pi, put them under a `rearview` key in `settings.json`, for example `"rearview": { "rows": 5 }`, then run `/reload`.

## Development

The checks that CI runs on every push and pull request:

```sh
claude plugin validate .
claude plugin test .
npm ci
npm run typecheck:pi
npm run test:pi
```

The design notes are in `docs/handover.md`, the repo rules in `AGENTS.md`.
