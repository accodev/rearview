import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { visibleWidth, type TUI } from '@earendil-works/pi-tui'
import { kindOf, ROWS, shadeOf, streamLines, type Kind, type Style, type Tone } from '../claude/stream.ts'
import { emptyStream, finishCall, prune, startCall, updateCall, view } from './panel.ts'

const WIDGET = 'rearview'
// Finished sources leave the legend with no event.
const TICK_MS = 1_000

export type Settings = { rows: number }
export function readSettings(raw: unknown): Settings {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const x = Math.round(Number(o.rows))
  return { rows: Number.isFinite(x) && x > 0 ? Math.min(50, x) : ROWS }
}

// Pi theme tokens nearest the Claude Code theme keys, so the stream follows the person's theme.
const TONE = {
  dbg: 'dim', inf: 'success', wrn: 'warning', err: 'error', crt: 'error', dim: 'dim', text: 'text',
  handback: 'customMessageLabel', kw: 'syntaxKeyword', str: 'syntaxString', num: 'syntaxNumber', type: 'syntaxType',
  comment: 'syntaxComment', add: 'toolDiffAdded', del: 'toolDiffRemoved',
  read: 'mdLink', edit: 'syntaxFunction', bash: 'bashMode', web: 'thinkingHigh',
} as const satisfies Record<Tone, string>
// A source takes its kind's token; red stays for errors.
const KIND = { bg: 'bashMode', fg: 'toolTitle', agent: 'accent', handback: 'customMessageLabel' } as const satisfies Record<Kind, string>
// pi-tui's theme has no dim attribute: SGR 2 and 22 around the text.
const faint = (s: string) => `\x1b[2m${s}\x1b[22m`

export default function rearview(pi: ExtensionAPI) {
  let settings = readSettings(undefined)
  const stream = emptyStream()
  let ctx: ExtensionContext | undefined
  let tui: TUI | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  let isShown = false

  function hide() {
    if (timer) clearInterval(timer)
    timer = undefined
    if (isShown) ctx?.ui.setWidget(WIDGET, undefined)
    isShown = false
  }

  // /rearview turns the stream on; a second /rearview turns it off.
  function show(c: ExtensionContext) {
    ctx = c
    if (c.mode !== 'tui' || isShown) return
    isShown = true
    c.ui.setWidget(WIDGET, (t, theme) => {
      tui = t
      const style: Style = {
        fg: (tone, s) => (tone === 'crt' ? theme.inverse(theme.fg(TONE[tone], s)) : theme.fg(TONE[tone], s)),
        source: (color, s) => {
          const text = theme.fg(KIND[kindOf(color)], s)
          const shade = shadeOf(color)
          return shade === 1 ? theme.bold(text) : shade === 2 ? faint(text) : text
        },
        bold: (s) => theme.bold(s),
        underline: (s) => theme.underline(s),
      }
      return {
        render: (width: number) => {
          prune(stream, Date.now())
          return streamLines(view(stream), width, style, { rows: settings.rows, width: visibleWidth })
        },
        invalidate() {},
      }
    }, { placement: 'aboveEditor' })
    timer ??= setInterval(() => {
      if (prune(stream, Date.now())) tui?.requestRender()
    }, TICK_MS)
  }

  const redraw = (changed: boolean) => {
    if (changed && isShown) tui?.requestRender()
  }

  pi.registerCommand('rearview', {
    description: 'Turn the stream of tool calls and subagents on or off',
    handler: async (_args, c) => {
      if (isShown) hide()
      else show(c)
    },
  })

  pi.on('session_start', async (_e, c) => {
    ctx = c
    settings = readSettings((pi.getSettings() as Record<string, unknown>).rearview)
    stream.tasks.clear()
    stream.entries = []
    redraw(true)
  })

  pi.on('tool_execution_start', async (e) => {
    startCall(stream, e.toolCallId, e.toolName, e.args, Date.now())
    redraw(true)
  })

  pi.on('tool_execution_update', async (e) => {
    redraw(updateCall(stream, e.toolCallId, e.partialResult, Date.now()))
  })

  pi.on('tool_execution_end', async (e) => {
    const now = Date.now()
    finishCall(stream, e.toolCallId, e.result, e.isError, now)
    prune(stream, now)
    redraw(true)
  })

  pi.on('session_shutdown', async () => {
    hide()
    stream.tasks.clear()
    stream.entries = []
  })
}
