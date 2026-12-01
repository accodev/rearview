// The Pi pane's tasks: one per tool call, and one per subagent that a "subagent" tool streams
// (the Pi example extension's details: { results: [{ agent, task, status, messages }] }). No Pi host needed here.
import { cleanLine, firstLine, toolLine } from '../claude/parse.ts'
import type { Status, Task } from '../claude/pane.ts'

export const LINGER_MS = 30_000

export type PiTask = Task & { key: string; call: string }
export type Tasks = Map<string, PiTask>

const argsOf = (args: unknown) => (args && typeof args === 'object' ? (args as Record<string, unknown>) : undefined)

export function startCall(tasks: Tasks, id: string, tool: string, args: unknown, now: number): void {
  if (tasks.has(id)) return
  const head = toolLine(tool, argsOf(args))
  tasks.set(id, { key: id, call: id, kind: tool, title: head.slice(tool.length).trimStart() || tool, status: 'running', startedAt: now, lines: [] })
}

// A partial result holds the whole output so far, already cut to its tail by the tool.
export function resultText(result: unknown): string {
  const content = (result as { content?: unknown } | null)?.content
  if (!Array.isArray(content)) return ''
  return content.map((c) => (c && c.type === 'text' && typeof c.text === 'string' ? c.text : '')).join('')
}

export function lastLines(text: string, max: number): string[] {
  const lines = text.split('\n').map(cleanLine)
  while (lines.length && lines.at(-1) === '') lines.pop()
  return lines.slice(-Math.max(0, max))
}

type SubResult = { agent?: unknown; task?: unknown; status?: unknown; exitCode?: unknown; messages?: unknown }

// The subagents in a partial result's details, or undefined when it has none.
export function subagents(result: unknown): SubResult[] | undefined {
  const results = (result as { details?: { results?: unknown } } | null)?.details?.results
  return Array.isArray(results) ? results.filter((r): r is SubResult => Boolean(r) && typeof r === 'object') : undefined
}

// A subagent's tool calls as `Tool arg`, from its assistant messages. Its prose stays out.
export function subagentLines(messages: unknown, max: number): string[] {
  const out: string[] = []
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || m.role !== 'assistant' || !Array.isArray(m.content)) continue
    for (const part of m.content) {
      if (part && part.type === 'toolCall' && typeof part.name === 'string') out.push(toolLine(part.name, argsOf(part.arguments)))
    }
  }
  return out.slice(-Math.max(0, max))
}

const SUB_STATUS: Record<string, Status> = { pending: 'running', running: 'running', completed: 'done', failed: 'failed', aborted: 'killed' }

const same = (a: PiTask, b: PiTask) => JSON.stringify(a) === JSON.stringify(b)

// Returns whether anything shown changed. A call whose result names subagents is drawn as those subagents.
export function updateCall(tasks: Tasks, id: string, result: unknown, max: { bashLines: number; agentLines: number }, now: number): boolean {
  const call = tasks.get(id)
  const subs = subagents(result)
  if (!subs) {
    if (!call || call.status !== 'running') return false
    const lines = lastLines(resultText(result), max.bashLines)
    if (lines.join('\n') === call.lines.join('\n')) return false
    call.lines = lines
    return true
  }
  let changed = tasks.delete(id)
  subs.forEach((r, i) => {
    const key = `${id}#${i}`
    const old = tasks.get(key)
    const status = SUB_STATUS[String(r.status)] ?? 'running'
    const ended = status !== 'running'
    const next: PiTask = {
      key,
      call: id,
      kind: typeof r.agent === 'string' && r.agent !== '' ? r.agent : 'subagent',
      title: typeof r.task === 'string' ? firstLine(r.task) : '',
      status,
      ...(ended && typeof r.exitCode === 'number' ? { exit: r.exitCode } : {}),
      startedAt: old?.startedAt ?? call?.startedAt ?? now,
      ...(ended ? { endedAt: old?.endedAt ?? now } : {}),
      lines: subagentLines(r.messages, max.agentLines),
    }
    if (old && same(old, next)) return
    tasks.set(key, next)
    changed = true
  })
  return changed
}

// The call and its subagents end; they linger LINGER_MS, dim.
export function endCall(tasks: Tasks, id: string, isError: boolean, now: number): boolean {
  let changed = false
  for (const t of tasks.values()) {
    if (t.call !== id || t.status !== 'running') continue
    t.status = isError ? 'failed' : 'done'
    t.endedAt = now
    changed = true
  }
  return changed
}

export function prune(tasks: Tasks, now: number): boolean {
  let changed = false
  for (const [key, t] of tasks) {
    if (t.endedAt !== undefined && now - t.endedAt >= LINGER_MS) changed = tasks.delete(key) || changed
  }
  return changed
}
