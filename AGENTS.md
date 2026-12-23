# AGENTS.md

rearview is a Claude Code mod and a Pi extension. It streams the output of each background shell and subagent of the session into one log above the prompt. The design is in `docs/handover.md`.

## Feature parity: the first rule

rearview does the same in every agent it supports: Claude Code (`claude/`) and Pi (`pi/`). A change to what it shows or does lands in both in the same PR, with tests in each. A PR that changes one agent alone does not merge. A host that cannot do a feature at all is the only exception, and the PR names the missing host API. Pi 1.10.0 has no background task list and no subagent API: its bash tool has no background mode. The Pi extension streams the tool calls instead, from `tool_execution_start`, `tool_execution_update` and `tool_execution_end`. A tool call whose partial result has `details.results` (the Pi example extension's `subagent` tool) logs one source per result.

## Names

| Name | What it is |
|---|---|
| stream | rearview's one merged log of every task, in the order rearview read the lines, with a title row over the newest `rows` rows |
| band | where the stream draws: the `AbovePrompt` band in Claude Code, the `aboveEditor` widget in Pi |
| task | one background shell or subagent (Claude Code), or one tool call or one subagent of a `subagent` tool call (Pi) |
| source | a task as the stream shows it: a short tag (`dev` for `npm run dev`, the agent type) in its kind's colour and shade |
| kind | what a source is: `bg` background shell, `fg` foreground Bash call (every Pi tool call), `agent` subagent, `handback` a report with no source; it picks the hue, and tasks of one kind cycle shades plain, bold, dim |
| handback | a subagent's final report, one row `handback: <first line>` |
| syntax | colours of a code line (`claude/syntax.ts`): keyword, string, number, type, comment, diff `+`/`-`; the language comes from the source's command or the line's shape |
| level | a level word in a line (`DBG`, `INF`, `WRN`, `ERR`, `CRT` and their long forms); only that word takes the level's colour |
| highlight | a word in a line's message that takes a colour, never the whole line: `error`, `failed`, `✗`, `AssertionError`, `TS2322` red; `warn`, `deprecated` yellow; `✓`, `PASS`, `passed`, `ready` green; durations (`84ms`, `1.2s`) dim; URLs underlined. Whole words only. `highlights` in `claude/stream.ts` serves both hosts |
| start line | the tool result text that names a background shell's ID and output file |
| notification | the `<task-notification>` user message that ends a background shell |
| end row | the dim row that closes a task: `── npm run build exited 1 after 6s ──` |
| linger | the 30 s a finished task's source stays in the title row |

## Check

```sh
claude plugin validate .
claude plugin test .
```

CI runs both on the Claude Code build in `.github/tools/test/package.json` (2.1.333, Node 22). Raise it only on purpose, because the mod API can change between releases: edit the version, then run `npm install --package-lock-only` in that folder. `.github/tools/release` pins the build `publish.yml` tags with. Dependabot leaves both folders alone.

Run `claude plugin validate .` before `npm ci`, or on a copy without `node_modules`: validate stops past 4096 files.

## Hooks

- `claude/hooks.json` loads `claude/register.tsx` only. `plugin.json` points Claude Code at it with `"hooks": "./claude/hooks.json"`, since Claude Code looks in `hooks/` by default.
- `claude/stream.ts` draws the stream as lines with SGR codes, finds levels and source tags, and keeps the 200-row buffer. The Claude Code mod draws its lines through `markStyle` and `runs`, which turn each line into `Text` runs; the Pi extension and `scripts/screenshots.ts` draw them with their own `Style`. `/rearview` turns the stream on and off in both hosts; it is off by default.
- Claude Code draws the stream in the `AbovePrompt` band. The band is shared with other mods: the `AbovePromptList` hook moves rearview's row last and leaves the others' rows and order unchanged. A survey in the band wins: the hook passes. Collapsed, the newest line goes to `$.ui.status`; expanded or off, the status is cleared.
- Host differences: Claude Code logs a foreground Bash call's output when the command ends (the mod API sends no live output of it); Pi streams it live. Pi has no band to collapse, so no ticker. Pi measures widths with pi-tui's `visibleWidth`, Claude Code with `cells` in `claude/stream.ts`. The mockups' `‖ paused` and `● follow` states are not built: Claude Code's band does report `scroll.offset`, but rearview never draws more than `maxRows` rows, so its row never scrolls; Pi's widget does not scroll.
- Source colours: the kind's key, `bg` bashBorder, `fg` ide, `agent` planMode, `handback` claude, in Claude Code; Pi tokens `bg` bashMode, `fg` toolTitle, `agent` accent, `handback` customMessageLabel. Tool names: Read/Grep/Glob suggestion (Pi mdLink), Edit/Write merged (syntaxFunction), Bash bashBorder (bashMode), WebFetch autoAccept (thinkingHigh). Levels: inactive, success, warning, error, error inverse (Pi dim, success, warning, error). Syntax: keyword autoAccept bold, string planMode, number claude, type suggestion, comment inactive, diff success/error (Pi syntax* and toolDiff* tokens). Red stays for errors.
- Handback: Claude Code reads the Agent tool's result from the transcript; an async agent's result is its launch message, and the mod API gives no later report, so it gets none. Pi reads the subagent tool's last assistant text.
- `claude/parse.ts` holds the start line and notification parsers, `cleanLine`, `readPlan` and `toolLine`. Both formats are undocumented and change without notice: keep them there, with tests in `tests/parse.test.ts` and property tests in `pi/tests.ts`.
- Do not hook `tool.call` or `tool.run` on Bash. A hook that may match a tool turns off its move to the background, which breaks `run_in_background` and Ctrl+B.
- Register each event once, or each time with its own matcher. A second `on` of the same event without one throws.
- No `import()`, `require`, Node or DOM. Use `$.fs`, `$.session`, `$.agent` and `$.clock`.
- Colors come from theme keys on every surface, the terminal too, so the stream follows the person's theme. Never hex or `ansi256`.

## Pi

- `pi/index.ts` is the Pi extension, loaded through `pi.extensions` in `package.json`. It draws the stream with `ctx.ui.setWidget` above the editor.
- `pi/panel.ts` holds what needs no Pi host: the sources, their new lines, their linger and the subagent mapping. It imports `claude/parse.ts` and `claude/stream.ts`, which the npm package ships too.
- Pi settings live under the `rearview` key of Pi's `settings.json`: `rows`.
- Pi tests live in `pi/tests.ts`. A `*.test.ts` name would make `claude plugin test` run them with the Claude Code test kit. The parsers get fast-check property tests there.
- Check with `npm ci`, `npm run typecheck:pi` and `npm run test:pi`. CI runs them after the Claude Code steps.
- Bump `version` in `package.json` with the one in `plugin.json`.
- The Pi extension is on npm as `@accodev/rearview`. `publish.yml` stages each new version through npm trusted publishing; a maintainer approves it with 2FA on npmjs.com.

## Types

- `types/index.d.ts` is the `$.state` contract: the `rearview.tasks`, `rearview.log`, `rearview.foreground` and `rearview.isOn` atoms the stream draws from. `plugin.json` names it under `"types"`. Change an atom's `shape` tag in `claude/register.tsx` when its fields change.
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
