import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { visibleWidth, type TUI } from '@earendil-works/pi-tui'
import { ROWS, streamLines, type Style, type Tone } from '../claude/stream.ts'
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

// Levels as in Claude Code: DBG dim, INF green, WRN yellow, ERR red, CRT inverse red.
const TONE = { dbg: 'dim', inf: 'success', wrn: 'warning', err: 'error', crt: 'error', dim: 'dim', text: 'text' } as const satisfies Record<Tone, string>
// One colour per source; red stays for errors.
const SOURCES = ['syntaxVariable', 'accent', 'mdLink', 'bashMode', 'thinkingHigh', 'syntaxString', 'mdHeading', 'thinkingXhigh', 'warning', 'success'] as const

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
        source: (color, s) => theme.fg(SOURCES[color % SOURCES.length]!, s),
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
