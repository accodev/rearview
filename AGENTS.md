# AGENTS.md

rearview is a Claude Code mod and a Pi extension. It shows the last lines of each background shell and subagent of the session in a pane beside the chat. The design is in `docs/handover.md`.

## Feature parity: the first rule

rearview does the same in every agent it supports: Claude Code (`claude/`) and Pi (`pi/`). A change to what it shows or does lands in both in the same PR, with tests in each. A PR that changes one agent alone does not merge. A host that cannot do a feature at all is the only exception, and the PR names the missing host API. Pi 1.6.0 has no background task list and no subagent API: its bash tool has no background mode. The Pi extension shows the running tool calls instead, from `tool_execution_start`, `tool_execution_update` and `tool_execution_end`. A tool call whose partial result has `details.results` (the Pi example extension's `subagent` tool) shows one task per result.

## Names

| Name | What it is |
|---|---|
| pane | rearview's panel beside the chat (Claude Code) or the widget above the editor (Pi) |
| task | one background shell or subagent (Claude Code), or one tool call or one subagent of a `subagent` tool call (Pi) |
| header | a task's first row: kind, ID or description, age, status |
| tail | a task's last lines under its header |
| start line | the tool result text that names a background shell's ID and output file |
| notification | the `<task-notification>` user message that ends a background shell |
| linger | the 30 s a finished task stays, dim |
| cards | the pane design with one rounded box per task and a kind badge (`BASH`, `EXPLORE`) in its header |
| rail | the pane design with a coloured bar down the left of each task: yellow running, red failed, green done |

## Check

```sh
claude plugin validate .
claude plugin test .
```

CI runs both on the Claude Code build in `.github/tools/test/package.json` (2.1.333, Node 22). Raise it only on purpose, because the mod API can change between releases: edit the version, then run `npm install --package-lock-only` in that folder. `.github/tools/release` pins the build `publish.yml` tags with. Dependabot leaves both folders alone.

Run `claude plugin validate .` before `npm ci`, or on a copy without `node_modules`: validate stops past 4096 files.

## Hooks

- `claude/hooks.json` loads `claude/register.tsx` only. `plugin.json` points Claude Code at it with `"hooks": "./claude/hooks.json"`, since Claude Code looks in `hooks/` by default.
- `claude/pane.ts` draws both designs, `cards` and `rail`, as lines with SGR codes. The Claude Code mod draws them through `markStyle` and `runs`, which turn each line into `Text` runs; the Pi extension and `scripts/screenshots.ts` draw them with their own `Style`. The `layout` setting picks the design. The pane opens only with `/rearview`, in both hosts. Host difference: in Pi a second `/rearview` hides the widget, since a Pi widget has no close button; Claude Code's pane closes with its own controls. Both cap the pane at 10 tasks with a `+N more` row, running tasks first, then the newest. Pi also caps it at 40 rows, since its widget sits above the editor; Claude Code's pane scrolls, so it has no row cap. Agents are blue in both: `ansi256(4)` or `suggestion` in Claude Code, `mdLink` in Pi. Pi measures widths with pi-tui's `visibleWidth`, Claude Code with `cells` in `claude/pane.ts`.
- `claude/parse.ts` holds the start line and notification parsers, the tail buffer and the header text. Both formats are undocumented and change without notice: keep them there, with tests in `tests/parse.test.ts` and property tests in `pi/tests.ts`.
- Do not hook `tool.call` or `tool.run` on Bash. A hook that may match a tool turns off its move to the background, which breaks `run_in_background` and Ctrl+B.
- Register each event once, or each time with its own matcher. A second `on` of the same event without one throws.
- No `import()`, `require`, Node or DOM. Use `$.fs`, `$.session`, `$.agent` and `$.clock`.
- Colors come from `ansi256(n)` with n below 16 on the terminal, or theme keys elsewhere. Never hex.

## Pi

- `pi/index.ts` is the Pi extension, loaded through `pi.extensions` in `package.json`. It draws the pane with `ctx.ui.setWidget` above the editor.
- `pi/panel.ts` holds what needs no Pi host: the tasks, their linger and the subagent mapping. It imports `claude/parse.ts` and `claude/pane.ts`, which the npm package ships too.
- Pi settings live under the `rearview` key of Pi's `settings.json`: `layout`, `bashLines`, `agentLines`.
- Pi tests live in `pi/tests.ts`. A `*.test.ts` name would make `claude plugin test` run them with the Claude Code test kit. The parsers get fast-check property tests there.
- Check with `npm ci`, `npm run typecheck:pi` and `npm run test:pi`. CI runs them after the Claude Code steps.
- Bump `version` in `package.json` with the one in `plugin.json`.
- The Pi extension is on npm as `@accodev/rearview`. `publish.yml` stages each new version through npm trusted publishing; a maintainer approves it with 2FA on npmjs.com.

## Types

- `types/index.d.ts` is the `$.state` contract: the `rearview.tasks` atom the pane draws from. `plugin.json` names it under `"types"`. Change its `shape` tag in `claude/register.tsx` when a task's fields change.
- `.claude-plugin/types` is generated by `claude --plugin-dir .` in an interactive session and gitignored. Do not edit or commit it.

## Ship

- Conventional Commits. One PR per change, CI green, rebase merge.
- Size each PR as a release and bump `version` in `plugin.json` and `package.json` in the same PR:
  - MAJOR: a breaking change, marked `!` in the type, such as a removed setting or a raised `engines["claude-code"]`.
  - MINOR: `feat`, something users can see or do that is new.
  - PATCH: `fix` or `perf`.
  - No bump: `docs`, `ci`, `test`, `chore` or `refactor` with no change users see.
- The merge of a PR that raises the version runs `publish.yml`: it tags `rearview--v<version>` with `claude plugin tag --push`, creates the GitHub release and stages the version on npm. Do not tag or release by hand.
- Keep `engines["claude-code"]` out of `marketplace.json`: Claude Code 2.0.15 to 2.1.75 reject a marketplace whose entry has it.
- A feature on a newer API switches itself off on older builds. Wrap a new `$` call in try/catch.
- Workflows pin each action to a commit SHA with the version in a comment, and give write permissions per job.
- Comments say why, never what.
- All files are LF.
