import { atom, read, update } from 'claude-code'
import type { AgentInfo, EngineInterface, PluginOptions, Register, SessionMessage } from 'claude-code'

import type { RearviewStatus, RearviewTask } from '../types'
import { appendTail, parseNotification, parseStart, readPlan, tailRows, toolLine, type Start } from './parse.ts'
import { duration, markStyle, paneLines, runs, type Task, type Tone, type Variant } from './pane.ts'

const PANE = 'rearview'
const TITLE = 'Rearview'
const LINGER_MS = 30_000
// The rows read per subagent: enough for its last agentLines tool calls, with text-only rows between.
const agentRows = () => Math.max(20, settings.agentLines * 3)
// Change the tag when a task's fields change: it declines what an earlier version stored.
const tasks = atom({ plugin: 'rearview', key: 'tasks' } as const, [], { shape: 'tasks-2' })

type Settings = { layout: Variant; bashLines: number; agentLines: number; pollMs: number }
function readSettings(o: PluginOptions): Settings {
  const n = (v: unknown, d: number, min: number, max: number) => {
    const x = Math.round(Number(v))
    return Number.isFinite(x) && v !== '' && v !== undefined ? Math.min(max, Math.max(min, x)) : d
  }
  return {
    layout: o.layout === 'rail' ? 'rail' : 'cards',
    bashLines: n(o.bashLines, 10, 1, 100),
    agentLines: n(o.agentLines, 5, 1, 50),
    pollMs: n(o.pollMs, 1500, 250, 60_000),
  }
}

// Terminal slots 0-15 take each person's color scheme; other surfaces take theme keys.
// Agents are blue in both hosts: ansi256(4) and 'suggestion' here, Pi's 'mdLink'. 'text' and 'dim' take the surface's own text color.
const TERMINAL: Partial<Record<Tone, string>> = { run: 'ansi256(3)', agent: 'ansi256(4)', done: 'ansi256(2)', fail: 'ansi256(1)' }
const THEME: Partial<Record<Tone, string>> = { run: 'warning', agent: 'suggestion', done: 'success', fail: 'error' }

// Bookkeeping the drawing does not read; a hot reload starts it over from the transcript.
let settings = readSettings({})
let isStarted = false
let isBusy = false
let isRemote = false
let lastUuid: string | undefined
let shownAges = ''

const isFinished = (t: RearviewTask) => t.status !== 'running'

function addShell(list: RearviewTask[], start: Start, now: number): RearviewTask[] {
  const key = `bash:${start.id}`
  if (list.some((t) => t.key === key)) return list
  return [...list, { key, kind: 'bash', label: start.id, startedAt: now, status: 'running', path: start.path, lines: [], partial: '' }]
}

function endShell(list: RearviewTask[], id: string, status: RearviewStatus, now: number, exit?: number): RearviewTask[] {
  return list.map((t) => (t.key === `bash:${id}` && !isFinished(t) ? { ...t, status, endedAt: now, ...(exit === undefined ? {} : { exit }) } : t))
}

// Start lines and notifications in the rows, oldest first. A shell that ended before the first read stays out.
function scanRows(list: RearviewTask[], rows: SessionMessage[], now: number, isFirst: boolean): RearviewTask[] {
  const ended = new Set<string>()
  for (const row of rows) {
    const texts = [row.text, ...(row.toolResults ?? []).map((r) => r.text), ...row.toolUses.map((u) => u.text ?? '')]
    for (const text of texts) {
      const start = text ? parseStart(text) : null
      if (start) list = addShell(list, start, now)
      if (row.role !== 'user' || !text) continue
      for (const note of parseNotification(text)) {
        if (isFirst) ended.add(`bash:${note.id}`)
        else list = endShell(list, note.id, note.status, now, note.exit)
      }
    }
  }
  return isFirst ? list.filter((t) => !ended.has(t.key)) : list
}

async function readTranscript($: EngineInterface, list: RearviewTask[], now: number): Promise<RearviewTask[]> {
  const isFirst = lastUuid === undefined
  const got = isFirst ? await $.session.messages({ last: 4096 }) : await $.session.messages({ after: lastUuid! })
  if (!Array.isArray(got)) {
    // The row went with a compaction or /clear: read the newest rows again on the next tick.
    lastUuid = undefined
    return list
  }
  const rows = got as SessionMessage[]
  const tail = rows.at(-1)?.uuid
  if (tail) lastUuid = tail
  return scanRows(list, rows, now, isFirst)
}

function agentLines(rows: SessionMessage[], max: number): string[] {
  const out: string[] = []
  for (const row of rows) {
    // Tool calls only: the agent's own prose stays out of the tail.
    if (row.role !== 'assistant') continue
    for (const use of row.toolUses) out.push(toolLine(use.tool, use.input))
  }
  return out.slice(-max)
}

const AGENT_END: Record<string, RearviewStatus> = { completed: 'done', failed: 'failed', killed: 'killed' }

async function readAgents($: EngineInterface, list: RearviewTask[], now: number): Promise<RearviewTask[]> {
  let agents: AgentInfo[]
  try {
    agents = await $.agent.list()
  } catch {
    return list
  }
  const byKey = new Map(agents.map((a) => [`agent:${a.id}`, a]))
  const next: RearviewTask[] = []
  for (const t of list) {
    if (!t.key.startsWith('agent:') || isFinished(t)) {
      next.push(t)
      continue
    }
    const a = byKey.get(t.key)
    const live = a && (a.taskStatus === 'running' || a.taskStatus === 'pending')
    next.push(live ? t : { ...t, status: (a && AGENT_END[a.taskStatus]) ?? 'done', endedAt: now })
  }
  for (const a of agents) {
    if (a.taskStatus !== 'running' && a.taskStatus !== 'pending') continue
    const key = `agent:${a.id}`
    const rows = await $.session.messages({ agentId: a.id, last: agentRows() }).catch(() => null)
    const lines = Array.isArray(rows) ? agentLines(rows as SessionMessage[], settings.agentLines) : undefined
    const i = next.findIndex((t) => t.key === key)
    if (i < 0) next.push({ key, kind: a.type, label: a.description, startedAt: a.startTime, status: 'running', lines: lines ?? [], partial: '' })
    else if (lines) next[i] = { ...next[i]!, lines }
  }
  return next
}

async function readTail($: EngineInterface, t: RearviewTask): Promise<RearviewTask> {
  if (!t.path || isRemote) return t
  try {
    const { size } = await $.fs.stat(t.path)
    if (size === t.seen) return t
    const plan = readPlan(t.seen, size)
    let tail = plan.from === 0 && t.seen !== undefined && size < t.seen ? { lines: [], partial: '' } : { lines: t.lines, partial: t.partial }
    for (const r of plan.ranges) tail = appendTail(tail, await $.fs.read(t.path, r), settings.bashLines)
    return { ...t, seen: size, ...tail }
  } catch {
    return t
  }
}

const same = (a: RearviewTask[], b: RearviewTask[]) => JSON.stringify(a) === JSON.stringify(b)

async function tick($: EngineInterface): Promise<void> {
  if (isBusy) return
  isBusy = true
  try {
    const now = await $.clock.now()
    const before = await read($, tasks)
    let list = await readTranscript($, before, now).catch(() => before)
    list = await readAgents($, list, now)
    // A shell that just ended gets one more read, for what it wrote last.
    list = await Promise.all(list.map((t) => (t.status === 'running' || t.endedAt === now ? readTail($, t) : t)))
    list = list.filter((t) => t.endedAt === undefined || now - t.endedAt < LINGER_MS)
    if (!same(before, list)) await update($, tasks, () => list)
    else {
      const ages = list.map((t) => duration(now - (t.endedAt ?? t.startedAt))).join()
      if (ages !== shownAges) $.ui.invalidate('ui.render')
      shownAges = ages
    }
  } finally {
    isBusy = false
  }
}

async function start($: EngineInterface): Promise<void> {
  if (isStarted) return
  isStarted = true
  isRemote = Boolean(await $.session.info().then((i) => i.isWorkspaceRemote).catch(() => false))
  $.clock.every(settings.pollMs, () => void tick($).catch(() => {}))
  void tick($).catch(() => {})
}

export const register: Register = (on, options) => {
  settings = readSettings(options)

  on('session.start', async ($, e, next) => {
    const result = await next(e)
    void $.command.register({ name: 'rearview', description: 'Show the background shells and subagents of this session' }).catch(() => {})
    void start($)
    return result
  })

  on('command.run', { command: 'rearview' }, async ($) => {
    await $.ui.open({ id: PANE, title: TITLE })
    void start($)
    return { text: 'Rearview opened.' }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const color = e.surface === 'terminal' ? TERMINAL : THEME
    const width = Math.max(10, e.props.bodyColumns)
    const now = await $.clock.now()
    const list = await read($, tasks)
    if (list.length === 0) return <Text dimColor>No background tasks.</Text>

    const shown: Task[] = list.map((t) => ({
      kind: t.kind,
      title: t.label,
      status: t.status,
      startedAt: t.startedAt,
      ...(t.endedAt === undefined ? {} : { endedAt: t.endedAt }),
      ...(t.exit === undefined ? {} : { exit: t.exit }),
      lines: isRemote && t.path ? [] : tailRows(t, t.kind === 'bash' ? settings.bashLines : settings.agentLines),
    }))
    const lines = paneLines(shown, width, settings.layout, markStyle, {
      now,
      heading: false,
      bashLines: settings.bashLines,
      agentLines: settings.agentLines,
      // The pane scrolls: no row cap, only the task cap.
      maxLines: Infinity,
    })
    return (
      <Box flexDirection="column">
        {lines.map((line) => (
          <Text wrap="truncate">
            {runs(line || ' ').map((r) => {
              const c = r.tone && color[r.tone]
              return <Text {...(c ? { color: c } : {})} dimColor={r.tone === 'dim'} bold={r.bold === true} inverse={r.inverse === true}>{r.text}</Text>
            })}
          </Text>
        ))}
      </Box>
    )
  })
}
