# rearview

[![npm](https://img.shields.io/npm/v/@accodev/rearview)](https://www.npmjs.com/package/@accodev/rearview)
[![ci](https://github.com/accodev/rearview/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/accodev/rearview/actions/workflows/ci.yml)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/accodev/rearview/badge)](https://scorecard.dev/viewer/?uri=github.com/accodev/rearview)
[![license](https://img.shields.io/github/license/accodev/rearview)](LICENSE)

rearview shows the last lines of each background shell and subagent of your session in a pane beside the chat, updated while they run. You no longer open `/tasks` or a second terminal to see what a background job prints. It works in Claude Code and in Pi.

## How it works

In Claude Code the pane lists each running task:

- A background shell (`run_in_background`, or a command moved with Ctrl+B) shows its ID, its age and the last 10 lines of its output file.
- A subagent shows its type, its description, its age and its last 5 tool calls, such as `Read src/a.ts` or `Bash npm test`. Its own prose stays out.

Each task is its header with its tail under it, stacked top to bottom. The `layout` setting picks one of two designs:

- `cards` (default): one rounded box per task, with a kind badge (`BASH`, `EXPLORE`) in its header.
- `rail`: a coloured bar down the left of each task, yellow running, red failed, green done.

A finished task stays 30 seconds, dim, with its non-zero exit code or `done`, `failed` or `killed`, then leaves. In `rail` its bar keeps the red or green. `/rearview` opens the pane; it never opens by itself. With no task it shows `No background tasks.`

rearview reads each output file's path from the transcript text Claude Code writes, so it needs no path of its own. It hooks no tool call, so background shells and Ctrl+B keep working.

Pi 1.6.0 has no background shells and no subagents of its own. There `/rearview` shows and hides the pane above the editor. It shows each running tool call with its last 10 lines. A `subagent` tool call of the Pi example extension (`examples/extensions/subagent`) shows as one task per subagent, with its tool calls as the tail.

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
| `layout` | `cards` | The pane design: `cards` or `rail`. |
| `bashLines` | `10` | Lines per background shell, 1 to 100. In Pi, lines per tool call. |
| `agentLines` | `5` | Tool calls per subagent, 1 to 50. |
| `pollMs` | `1500` | How often the pane reads the transcript and the output files, in milliseconds. Claude Code only. |

In Claude Code, set them in `/plugin`, or from the shell:

```sh
echo '{"bashLines": 20}' | claude plugin configure rearview@rearview --values-stdin
```

In Pi, put them under a `rearview` key in `settings.json`, for example `"rearview": { "layout": "rail", "bashLines": 20 }`, then run `/reload`.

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
