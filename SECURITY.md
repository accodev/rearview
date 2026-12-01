# Security policy

## Supported versions

Only the latest release gets fixes. It is the `latest` tag of `@accodev/rearview` on npm and the newest `rearview--v*` tag on GitHub.

## Reporting a vulnerability

Report a vulnerability privately at https://github.com/accodev/rearview/security/advisories/new. Do not open a public issue.

A vulnerability here is a way to make rearview read a file, run a command or send data that the user did not ask for. Examples: a transcript text that makes the Claude Code mod read a file other than a background shell's output file, or tool output that draws escape sequences outside the pane.

## Disclosure

- A first answer comes within 7 days.
- A fix for a confirmed vulnerability ships as a patch release within 30 days.
- The advisory is published with the fix. Public disclosure waits for the fix, or for 90 days after the report, whichever comes first.
