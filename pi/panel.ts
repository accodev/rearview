// The Pi stream's sources: one per tool call, and one per subagent that a "subagent" tool streams
// (the Pi example extension's details: { results: [{ agent, task, status, messages }] }). No Pi host needed here.
import { cleanLine, firstLine, toolLine } from '../claude/parse.ts'
import type { Lang } from '../claude/syntax.ts'
import { endText, entry, langOf, lineEntries, nextColor, push, sourceTag, type Entry, type View } from '../claude/stream.ts'

export const LINGER_MS = 30_000

export type Status = 'running' | 'done' | 'failed' | 'killed'
export type PiTask = {
  key: string
  call: string
  tag: string
  title: string
  color: number
  lang?: Lang
  status: Status
  startedAt: number
  endedAt?: number
  exit?: number
  // A tool call's complete lines logged (counted from the output's first line), the line being written,
  // and whether it sent partial results; a subagent's tool calls logged.
  logged: number
  partial: string
  streams: boolean
  tools: number
}
export type Stream = { tasks: Map<string, PiTask>; entries: Entry[] }

export const emptyStream = (): Stream => ({ tasks: new Map(), entries: [] })

const argsOf = (args: unknown) => (args && typeof args === 'object' ? (args as Record<string, unknown>) : undefined)

function add(s: Stream, entries: Entry[]): boolean {
  if (entries.length) s.entries = push(s.entries, entries)
  return entries.length > 0
}

export function startCall(s: Stream, id: string, tool: string, args: unknown, now: number): void {
  if (s.tasks.has(id)) return
  const a = argsOf(args)
  const command = tool === 'bash' && typeof a?.command === 'string' ? firstLine(a.command) : undefined
  const title = command ?? toolLine(tool, a)
  const lang = command ? langOf(command) : undefined
  s.tasks.set(id, {
    key: id, call: id, tag: command ? sourceTag(command) : tool, title, color: nextColor([...s.tasks.values()], 'fg'), ...(lang ? { lang } : {}),
    status: 'running', startedAt: now, logged: 0, partial: '', streams: false, tools: 0,
  })
}

// A partial result holds the whole output so far, already cut to its tail by the tool.
export function resultText(result: unknown): string {
  const content = (result as { content?: unknown } | null)?.content
  if (!Array.isArray(content)) return ''
  return content.map((c) => (c && c.type === 'text' && typeof c.text === 'string' ? c.text : '')).join('')
}

type SubResult = { agent?: unknown; task?: unknown; status?: unknown; exitCode?: unknown; messages?: unknown }

// The subagents in a partial result's details, or undefined when it has none.
export function subagents(result: unknown): SubResult[] | undefined {
  const results = (result as { details?: { results?: unknown } } | null)?.details?.results
  return Array.isArray(results) ? results.filter((r): r is SubResult => Boolean(r) && typeof r === 'object') : undefined
}

// A subagent's tool calls as `tool arg`, from its assistant messages. Its prose stays out.
export function subagentTools(messages: unknown): string[] {
  const out: string[] = []
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || m.role !== 'assistant' || !Array.isArray(m.content)) continue
    for (const part of m.content) {
      if (part && part.type === 'toolCall' && typeof part.name === 'string') out.push(toolLine(part.name, argsOf(part.arguments)))
    }
  }
  return out
}

// A subagent's final report: its last assistant message's text.
export function subagentReport(messages: unknown): string {
  const list = Array.isArray(messages) ? messages : []
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i]
    if (!m || m.role !== 'assistant' || !Array.isArray(m.content)) continue
    const text = m.content.map((p: { type?: unknown; text?: unknown } | null) => (p && p.type === 'text' && typeof p.text === 'string' ? p.text : '')).join('\n')
    if (text.trim() !== '') return firstLine(text)
  }
  return ''
}

// Pi's bash result holds the whole output from its first line, cut to its last 2,000 lines or 50 KB;
// details.truncation then says how many lines went before it. Only lines past `logged` are new.
function outputEntries(t: PiTask, text: string, result: unknown, now: number): Entry[] {
  const parts = text.split('\n')
  t.partial = parts.pop()!
  const tr = (result as { details?: { truncation?: { totalLines?: unknown; outputLines?: unknown } } } | null)?.details?.truncation
  const before = tr && typeof tr.totalLines === 'number' && typeof tr.outputLines === 'number' ? Math.max(0, tr.totalLines - tr.outputLines) : 0
  const from = Math.max(0, t.logged - before)
  const added = parts.slice(from)
  t.logged = Math.max(t.logged, before + parts.length)
  return lineEntries(t, added, now)
}

// The bash tool's final text adds a truncation note and the exit status after a blank line.
// Found with lastIndexOf, then matched anchored: a regex that scans from each `\n` is quadratic.
const EXIT = /^Command exited with code (\d+)\s*$/
const NOTE = /^\[Showing [^\]]*\]\s*$/
// The text before the last `marker` and what the anchored `re` read after it, newlines before it cut.
function tailMatch(text: string, marker: string, re: RegExp): { head: string; m: RegExpExecArray } | undefined {
  const at = text.lastIndexOf(marker)
  const m = at < 0 ? null : re.exec(text.slice(at))
  if (!m) return undefined
  let end = at
  while (end > 0 && text[end - 1] === '\n') end--
  return { head: text.slice(0, end), m }
}

const SUB_STATUS: Record<string, Status> = { pending: 'running', running: 'running', completed: 'done', failed: 'failed', aborted: 'killed' }

function end(s: Stream, t: PiTask, status: Status, now: number, exit?: number): Entry[] {
  t.status = status
  t.endedAt = now
  if (exit !== undefined) t.exit = exit
  const last = cleanLine(t.partial)
  t.partial = ''
  return [...(last ? lineEntries(t, [last], now) : []), entry(t, 'end', endText(t.title, status, t.exit, now - t.startedAt), now)]
}

// Returns whether the stream changed. A call whose result names subagents is logged as those subagents.
export function updateCall(s: Stream, id: string, result: unknown, now: number): boolean {
  const call = s.tasks.get(id)
  const subs = subagents(result)
  if (!subs) {
    if (!call || call.status !== 'running') return false
    call.streams = true
    return add(s, outputEntries(call, resultText(result), result, now))
  }
  let changed = s.tasks.delete(id)
  const out: Entry[] = []
  subs.forEach((r, i) => {
    const key = `${id}#${i}`
    let t = s.tasks.get(key)
    if (!t) {
      t = {
        key, call: id, tag: typeof r.agent === 'string' && r.agent !== '' ? r.agent : 'subagent',
        title: typeof r.task === 'string' ? firstLine(r.task) : '', color: nextColor([...s.tasks.values()], 'agent'),
        status: 'running', startedAt: call?.startedAt ?? now, logged: 0, partial: '', streams: false, tools: 0,
      }
      s.tasks.set(key, t)
      changed = true
    }
    const tools = subagentTools(r.messages)
    out.push(...tools.slice(t.tools).map((text) => entry(t!, 'tool', text, now)))
    t.tools = Math.max(t.tools, tools.length)
    const status = SUB_STATUS[String(r.status)] ?? 'running'
    if (t.status === 'running' && status === 'done') {
      const report = subagentReport(r.messages)
      if (report) out.push(entry(t, 'handback', report, now))
    }
    if (t.status === 'running' && status !== 'running') out.push(...end(s, t, status, now, typeof r.exitCode === 'number' ? r.exitCode : undefined))
  })
  return add(s, out) || changed
}

// The call ends with its final result. A tool that streamed (bash) logs the lines it had not sent yet;
// one that did not (read, grep) logs only its end row, so a long result does not flood the buffer.
export function finishCall(s: Stream, id: string, result: unknown, isError: boolean, now: number): boolean {
  let changed = false
  const call = s.tasks.get(id)
  let exit: number | undefined
  if (subagents(result)) changed = updateCall(s, id, result, now)
  else if (call && call.status === 'running') {
    let text = resultText(result)
    const code = tailMatch(text, 'Command exited with code ', EXIT)
    if (code) {
      exit = Number(code.m[1])
      text = code.head
    }
    text = tailMatch(text, '[Showing ', NOTE)?.head ?? text
    if (call.streams && text !== '(no output)') changed = add(s, outputEntries(call, text.endsWith('\n') ? text : `${text}\n`, result, now))
    call.partial = ''
  }
  const out: Entry[] = []
  for (const t of s.tasks.values()) if (t.call === id && t.status === 'running') out.push(...end(s, t, isError ? 'failed' : 'done', now, t.key === id ? exit : undefined))
  return add(s, out) || changed
}

export function prune(s: Stream, now: number): boolean {
  let changed = false
  for (const [key, t] of s.tasks) {
    if (t.endedAt !== undefined && now - t.endedAt >= LINGER_MS) changed = s.tasks.delete(key) || changed
  }
  return changed
}

export const view = (s: Stream): View => ({
  sources: [...s.tasks.values()].map((t) => ({ key: t.key, tag: t.tag, title: t.title, color: t.color })),
  entries: s.entries,
})
