import { atom, read, update } from 'claude-code'
import type { AgentInfo, EngineInterface, PluginOptions, Register, SessionMessage } from 'claude-code'

import type { RearviewEntry, RearviewStatus, RearviewTask } from '../types'
import { cleanLine, firstLine, parseNotification, parseStart, readPlan, toolLine, type Start } from './parse.ts'
import { colorOf, endText, entry, kindOf, langOf, lineEntries, shadeOf, sourceTag, markStyle, nextColor, push, runs, streamLines, ticker, type Entry, type Tone, type View } from './stream.ts'

const PLUGIN = 'rearview'
const LINGER_MS = 30_000
// Change a tag when its value's fields change: it declines what an earlier version stored.
const tasks = atom({ plugin: 'rearview', key: 'tasks' } as const, [], { shape: 'tasks-6' })
const log = atom({ plugin: 'rearview', key: 'log' } as const, [], { shape: 'log-2' })
// Foreground Bash calls already logged, newest FOREGROUND_IDS, so a reload logs none twice.
// null until the first read of the session: that read takes the calls already ended as logged.
const foreground = atom({ plugin: 'rearview', key: 'foreground' } as const, null, { shape: 'foreground-2' })
const isOn = atom({ plugin: 'rearview', key: 'isOn' } as const, false, { shape: 'on-1' })

type Settings = { rows: number; pollMs: number }
function readSettings(o: PluginOptions): Settings {
  const n = (v: unknown, d: number, min: number, max: number) => {
    const x = Math.round(Number(v))
    return Number.isFinite(x) && v !== '' && v !== undefined ? Math.min(max, Math.max(min, x)) : d
  }
  return { rows: n(o.rows, 10, 1, 50), pollMs: n(o.pollMs, 1500, 250, 60_000) }
}

// Theme keys on every surface, so the stream follows the person's theme. A source takes its kind's key;
// red stays for errors. 'text' takes the surface's own text color.
const KIND_KEY = { bg: 'bashBorder', fg: 'ide', agent: 'planMode', handback: 'claude' } as const
const TONE_KEY: Partial<Record<Tone, string>> = {
  dbg: 'inactive', dim: 'inactive', comment: 'inactive', inf: 'success', wrn: 'warning', err: 'error', crt: 'error',
  handback: 'claude', kw: 'autoAccept', str: 'planMode', num: 'claude', type: 'suggestion', add: 'success', del: 'error',
  read: 'suggestion', edit: 'merged', bash: 'bashBorder', web: 'autoAccept',
}

// Bookkeeping the drawing does not read; a hot reload starts it over from the transcript.
let settings = readSettings({})
let isStarted = false
let isBusy = false
let isRemote = false
let tickerText: string | undefined
let lastUuid: string | undefined
// Each Bash call's command, by its tool_use_id. After a hot reload the first read takes the newest 4096
// rows again, so the tool_use rows of results still to come are read again too.
const commands = new Map<string, string>()

const FOREGROUND_LINES = 20
const FOREGROUND_IDS = 200
const EXIT_CODE = /^Exit code (\d+)/

// A foreground Bash call shows in the transcript only once it ended: the mod API sends no live output
// of it. It becomes a finished source with its last lines; the tick adds its end row.
function addForeground(list: RearviewTask[], id: string, command: string, text: string, record: unknown, isError: boolean, now: number, out: Entry[]): RearviewTask[] {
  const key = `fg:${id}`
  if (list.some((t) => t.key === key)) return list
  const r = (record ?? {}) as { stdout?: unknown; stderr?: unknown }
  const raw = typeof r.stdout === 'string' || typeof r.stderr === 'string'
    ? [r.stdout, r.stderr].filter((x): x is string => typeof x === 'string' && x !== '').join('\n')
    : text.replace(EXIT_CODE, '')
  // Blank lines go before the cut, so the 20 rows are 20 lines with text.
  const lines = raw.split('\n').map(cleanLine).filter((l) => l.trim() !== '')
  const code = EXIT_CODE.exec(text)
  const title = cleanLine(command.split('\n')[0]!)
  const task: RearviewTask = {
    key, kind: 'bash', tag: sourceTag(title), label: title, color: nextColor(list, 'fg'), startedAt: now, ...lang(title),
    status: isError ? 'failed' : 'done', endedAt: now, partial: '', ...(code ? { exit: Number(code[1]) } : {}),
  }
  out.push(...lineEntries(task, lines.slice(-FOREGROUND_LINES), now))
  return [...list, task]
}

function lang(command: string): { lang?: NonNullable<RearviewTask['lang']> } {
  const l = langOf(command)
  return l ? { lang: l } : {}
}

const isFinished = (t: RearviewTask) => t.status !== 'running'

function addShell(list: RearviewTask[], start: Start, command: string | undefined, now: number): RearviewTask[] {
  const key = `bash:${start.id}`
  if (list.some((t) => t.key === key)) return list
  const title = command ? cleanLine(command.split('\n')[0]!) : start.id
  return [...list, { key, kind: 'bash', tag: command ? sourceTag(title) : start.id, label: title, color: nextColor(list, 'bg'), startedAt: now, ...(command ? lang(title) : {}), status: 'running', path: start.path, partial: '' }]
}

function endShell(list: RearviewTask[], id: string, status: RearviewStatus, now: number, exit?: number): RearviewTask[] {
  return list.map((t) => (t.key === `bash:${id}` && !isFinished(t) ? { ...t, status, endedAt: now, ...(exit === undefined ? {} : { exit }) } : t))
}

// Start lines and notifications in the rows, oldest first. A shell that ended before the first read stays out.
type Ended = { id: string; command: string; text: string; record: unknown; isError: boolean }
// A subagent's final report: the Agent tool's result, matched to its task by the spawned agent's id,
// else by the description (an older build sends no agentId).
type Handback = { description: string; type: string; agentId?: string; text: string }
const AGENT_TOOLS = new Set(['Agent', 'Task'])
// Each Agent call's description and type, by its tool_use_id, as commands holds Bash calls.
const agentCalls = new Map<string, { description: string; type: string; agentId?: string }>()

function scanRows(list: RearviewTask[], rows: SessionMessage[], now: number, isFirst: boolean, ended1: Ended[], handbacks: Handback[]): RearviewTask[] {
  const ended = new Set<string>()
  const background = new Set<string>()
  for (const row of rows) {
    for (const u of row.toolUses) {
      const command = (u.input as Record<string, unknown> | undefined)?.command
      if (u.tool === 'Bash' && typeof command === 'string') commands.set(u.tool_use_id, command)
      const input = (u.input ?? {}) as { description?: unknown; subagent_type?: unknown }
      if (AGENT_TOOLS.has(u.tool) && typeof input.description === 'string') {
        agentCalls.set(u.tool_use_id, { description: input.description, type: typeof input.subagent_type === 'string' ? input.subagent_type : 'agent', ...(u.agentId ? { agentId: u.agentId } : {}) })
      }
      if (u.tool === 'Bash' && (u.input as Record<string, unknown> | undefined)?.run_in_background === true) background.add(u.tool_use_id)
    }
    const texts: [string, string | undefined][] = [
      [row.text, undefined],
      ...(row.toolResults ?? []).map((r): [string, string | undefined] => [r.text, r.tool_use_id]),
      ...row.toolUses.map((u): [string, string | undefined] => [u.text ?? '', u.tool_use_id]),
    ]
    for (const [text, id] of texts) {
      const start = text ? parseStart(text) : null
      if (start) list = addShell(list, start, id === undefined ? undefined : commands.get(id), now)
      if (start && id !== undefined) background.add(id)
      if (row.role !== 'user' || !text) continue
      for (const note of parseNotification(text)) {
        if (isFirst) ended.add(`bash:${note.id}`)
        else list = endShell(list, note.id, note.status, now, note.exit)
      }
    }
  }
  // Foreground calls that ended; readTranscript decides which are new.
  for (const row of rows) {
    if (row.role !== 'user') continue
    for (const r of row.toolResults ?? []) {
      const call = agentCalls.get(r.tool_use_id)
      // An async agent's result is its launch message: its report comes later, by no API rearview reads.
      const agentRec = (r.result ?? {}) as { status?: unknown }
      if (call && !r.isError && agentRec.status !== 'async_launched' && !/^Async agent launched/.test(r.text)) {
        const text = firstLine(r.text.replace(/^\s+/, ''))
        if (text) handbacks.push({ ...call, text })
      }
      const command = commands.get(r.tool_use_id)
      const rec = r.result as { backgroundTaskId?: unknown } | undefined
      if (command === undefined || background.has(r.tool_use_id) || rec?.backgroundTaskId !== undefined || parseStart(r.text)) continue
      ended1.push({ id: r.tool_use_id, command, text: r.text, record: r.result, isError: r.isError })
    }
  }
  return isFirst ? list.filter((t) => !ended.has(t.key)) : list
}

async function readTranscript($: EngineInterface, list: RearviewTask[], now: number, out: Entry[]): Promise<RearviewTask[]> {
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
  const ended: Ended[] = []
  const handbacks: Handback[] = []
  list = scanRows(list, rows, now, isFirst, ended, handbacks)
  // The first read takes what already handed back as logged, as it does for ended shells.
  if (!isFirst) {
    for (const h of handbacks) {
      const task = h.agentId
        ? list.find((t) => t.key === `agent:${h.agentId}`)
        : list.findLast((t) => t.key.startsWith('agent:') && t.label === h.description)
      out.push(entry(task ?? { key: `handback:${h.type}`, tag: h.type, color: colorOf('handback', 0) }, 'handback', h.text, now))
    }
  }
  const stored = await read($, foreground)
  // The session's first read takes what already ended as logged; after a reload or a compaction the
  // stored IDs say what is new.
  // Only calls after the newest stored ID are new: the stored list keeps 200 IDs, and a window of 4096
  // rows can hold more calls than that.
  const known = new Set(stored ?? [])
  const fresh = stored === null ? [] : ended.slice(ended.findLastIndex((c) => known.has(c.id)) + 1)
  if (stored === null || fresh.length) {
    // The IDs are saved, in transcript order, before any row is built: a failed write logs nothing.
    const seen = new Set(ended.map((c) => c.id))
    const ids = [...(stored ?? []).filter((id) => !seen.has(id)), ...seen].slice(-FOREGROUND_IDS)
    await update($, foreground, () => ids)
  }
  for (const c of fresh) list = addForeground(list, c.id, c.command, c.text, c.record, c.isError, now, out)
  return list
}

const AGENT_END: Record<string, RearviewStatus> = { completed: 'done', failed: 'failed', killed: 'killed' }
const AGENT_ROWS = 40

async function readAgents($: EngineInterface, list: RearviewTask[], now: number, out: Entry[]): Promise<RearviewTask[]> {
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
    let i = next.findIndex((t) => t.key === key)
    if (i < 0) {
      next.push({ key, kind: a.type, tag: a.type, label: a.description, color: nextColor(next, 'agent'), startedAt: a.startTime, status: 'running', partial: '' })
      i = next.length - 1
    }
    const task = next[i]!
    const rows = await $.session.messages({ agentId: a.id, last: AGENT_ROWS }).catch(() => null)
    if (!Array.isArray(rows)) continue
    // Tool calls only: the agent's own prose stays out of the stream. The IDs already logged live in
    // $.state with the log, so a hot reload does not log them again.
    const tools = new Set(task.tools ?? [])
    let isNew = false
    for (const row of rows as SessionMessage[]) {
      if (row.role !== 'assistant') continue
      for (const use of row.toolUses) {
        if (tools.has(use.tool_use_id)) continue
        tools.add(use.tool_use_id)
        isNew = true
        out.push(entry(task, 'tool', toolLine(use.tool, use.input), now))
      }
    }
    if (isNew) next[i] = { ...task, tools: [...tools].slice(-AGENT_ROWS * 2) }
  }
  return next
}

// Reads what the output file added; complete lines go to the stream, the line being written waits.
async function readTail($: EngineInterface, t: RearviewTask, now: number, out: Entry[]): Promise<RearviewTask> {
  if (!t.path || isRemote || t.isGone) return t
  try {
    const { size } = await $.fs.stat(t.path)
    if (size === t.seen) return t
    const plan = readPlan(t.seen, size)
    let partial = plan.from === 0 && t.seen !== undefined && size < t.seen ? '' : t.partial
    for (const r of plan.ranges) {
      const parts = (partial + (await $.fs.read(t.path, r))).split('\n')
      partial = parts.pop()!
      out.push(...lineEntries(t, parts, now))
    }
    return { ...t, seen: size, partial }
  } catch {
    // Once per task: the row says why its lines stopped.
    if (t.isGone) return t
    out.push(entry(t, 'end', `⚠ ${t.key.slice('bash:'.length)} output file is gone, tail stopped`, now))
    return { ...t, isGone: true }
  }
}

function endEntries(t: RearviewTask, now: number): Entry[] {
  const last = cleanLine(t.partial)
  return [
    ...(last ? lineEntries(t, [last], now) : []),
    entry(t, 'end', endText(t.label, t.status, t.exit, t.key.startsWith('fg:') ? undefined : (t.endedAt ?? now) - t.startedAt), now),
  ]
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

async function tick($: EngineInterface): Promise<void> {
  if (isBusy) return
  isBusy = true
  try {
    const now = await $.clock.now()
    const before = await read($, tasks)
    const added: Entry[] = []
    let list = await readTranscript($, before, now, added).catch(() => before)
    list = await readAgents($, list, now, added)
    // A shell that just ended gets one more read, for what it wrote last, then its end row.
    const after: RearviewTask[] = []
    for (const t of list) {
      const read1 = t.status === 'running' || t.endedAt === now ? await readTail($, t, now, added) : t
      if (read1.endedAt === now) {
        added.push(...endEntries(read1, now))
        after.push({ ...read1, partial: '' })
      } else after.push(read1)
    }
    list = after.filter((t) => t.endedAt === undefined || now - t.endedAt < LINGER_MS)
    if (!same(before, list)) await update($, tasks, () => list)
    if (added.length) await update($, log, (old: RearviewEntry[]) => push(old, added))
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

function setTicker($: EngineInterface, text: string | undefined) {
  if (text === tickerText) return
  tickerText = text
  $.ui.status(text)
}

export const register: Register = (on, options) => {
  settings = readSettings(options)

  on('session.start', async ($, e, next) => {
    const result = await next(e)
    void $.command.register({ name: 'rearview', description: 'Turn the stream of background shells and subagents on or off' }).catch(() => {})
    void start($)
    return result
  })

  on('command.run', { command: 'rearview' }, async ($) => {
    const now = !(await read($, isOn))
    await update($, isOn, () => now)
    if (!now) setTicker($, undefined)
    void start($)
    return { text: now ? 'Rearview on.' : 'Rearview off.' }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (!(await read($, isOn)) || e.props.hasSurvey) {
      setTicker($, undefined)
      return next(e)
    }
    const list = await read($, tasks)
    const view: View = {
      sources: list.map((t) => ({ key: t.key, tag: t.tag, title: t.label, color: t.color })),
      entries: await read($, log),
    }
    // Collapsed, the band draws nothing: the newest line goes to the status line.
    setTicker($, e.props.isCollapsed ? ticker(view) : undefined)
    const { Box, Text } = $.ui.resolve(e)
    // The rule, the title and one row: a band with less room gets nothing.
    if (e.props.maxRows < 3) return next(e)
    const rows = Math.min(settings.rows, e.props.maxRows - 2)
    const lines = streamLines(view, Math.max(1, e.props.bodyColumns), markStyle, { rows })
    return (
      <Box flexDirection="column">
        {lines.map((line) => (
          <Text wrap="truncate">
            {runs(line || ' ').map((r) => {
              const shade = r.source === undefined ? 0 : shadeOf(r.source)
              const c = r.source !== undefined ? KIND_KEY[kindOf(r.source)] : r.tone && TONE_KEY[r.tone]
              return (
                <Text {...(c ? { color: c } : {})} dimColor={shade === 2 || r.tone === 'dim' || r.tone === 'dbg' || r.tone === 'comment'} bold={r.bold === true || shade === 1 || r.tone === 'kw'} underline={r.underline === true} inverse={r.tone === 'crt'}>
                  {r.text}
                </Text>
              )
            })}
          </Text>
        ))}
      </Box>
    )
  })

  // The band is shared: rearview's row goes last, under the others, which keep their order.
  on('ui.render', { component: 'AbovePromptList' }, async (_$, e, next) => {
    const rows = e.props.rows
    if (!rows.some((r) => r.plugin === PLUGIN)) return next(e)
    return next({ ...e, props: { ...e.props, rows: [...rows.filter((r) => r.plugin !== PLUGIN), ...rows.filter((r) => r.plugin === PLUGIN)] } })
  })
}
