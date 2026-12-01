import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { visibleWidth, type TUI } from '@earendil-works/pi-tui'
import { paneLines, type Style, type Tone, type Variant } from '../claude/pane.ts'
import { endCall, prune, startCall, updateCall, type Tasks } from './panel.ts'

const WIDGET = 'rearview'
// The ages in the headers move, and finished tasks leave, with no event.
const TICK_MS = 1_000

export type Settings = { layout: Variant; bashLines: number; agentLines: number }
export function readSettings(raw: unknown): Settings {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const n = (v: unknown, d: number, max: number) => {
    const x = Math.round(Number(v))
    return Number.isFinite(x) && x > 0 ? Math.min(max, x) : d
  }
  return { layout: o.layout === 'rail' ? 'rail' : 'cards', bashLines: n(o.bashLines, 10, 100), agentLines: n(o.agentLines, 5, 50) }
}

// Agents are blue in both hosts: Pi's 'mdLink', Claude Code's ansi256(4) and 'suggestion'.
const TONE = { run: 'warning', agent: 'mdLink', fail: 'error', done: 'success', text: 'text', dim: 'dim' } as const satisfies Record<Tone, string>

export default function rearview(pi: ExtensionAPI) {
  let settings = readSettings(undefined)
  const tasks: Tasks = new Map()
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

  // /rearview opens the pane; it stays until /rearview closes it.
  function open(c: ExtensionContext) {
    ctx = c
    if (c.mode !== 'tui' || isShown) return
    isShown = true
    c.ui.setWidget(WIDGET, (t, theme) => {
      tui = t
      const style: Style = {
        fg: (tone, s) => theme.fg(TONE[tone], s),
        badge: (tone, s) => theme.inverse(theme.bold(theme.fg(TONE[tone], s))),
        bold: (s) => theme.bold(s),
      }
      return {
        render: (width: number) => {
          const now = Date.now()
          prune(tasks, now)
          const list = [...tasks.values()]
          const lines = paneLines(list, width, settings.layout, style, { now, bashLines: settings.bashLines, agentLines: settings.agentLines, width: visibleWidth })
          return list.length ? lines : [...lines, theme.fg('dim', 'No background tasks.')]
        },
        invalidate() {},
      }
    }, { placement: 'aboveEditor' })
    timer ??= setInterval(() => {
      prune(tasks, Date.now())
      tui?.requestRender()
    }, TICK_MS)
  }

  const redraw = (changed: boolean) => {
    if (changed && isShown) tui?.requestRender()
  }

  pi.registerCommand('rearview', {
    description: 'Show or hide the running tool calls and subagents',
    handler: async (_args, c) => {
      if (isShown) hide()
      else open(c)
    },
  })

  pi.on('session_start', async (_e, c) => {
    ctx = c
    settings = readSettings((pi.getSettings() as Record<string, unknown>).rearview)
    tasks.clear()
    redraw(true)
  })

  pi.on('tool_execution_start', async (e) => {
    startCall(tasks, e.toolCallId, e.toolName, e.args, Date.now())
    redraw(true)
  })

  pi.on('tool_execution_update', async (e) => {
    redraw(updateCall(tasks, e.toolCallId, e.partialResult, settings, Date.now()))
  })

  pi.on('tool_execution_end', async (e) => {
    const now = Date.now()
    // The final result can carry the subagents' last state.
    updateCall(tasks, e.toolCallId, e.result, settings, now)
    endCall(tasks, e.toolCallId, e.isError, now)
    prune(tasks, now)
    redraw(true)
  })

  pi.on('session_shutdown', async () => {
    hide()
    tasks.clear()
  })
}
