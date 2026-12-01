// The text Claude Code writes to the transcript for background shells, and the tail of an output file.
// The start line and the notification are undocumented formats (seen on 2.1.333): they live here alone,
// with their own tests in tests/parse.test.ts and pi/tests.ts.

export type Start = { id: string; path: string }
export type EndStatus = 'done' | 'failed' | 'killed'
export type Notification = { id: string; status: EndStatus; path?: string; exit?: number }
export type Tail = { lines: string[]; partial: string }

// Ranged reads stop at 4 MiB; the first read of a file takes its last 64 KiB.
export const READ_MAX = 4 * 1024 * 1024
export const FIRST_READ = 64 * 1024

// "Command running in background with ID: <id>. Output is being written to: <path>.output"
const START = /with ID: ([A-Za-z0-9_-]+)\b[\s\S]*?written to: (.+?\.output)\b/

export function parseStart(text: string): Start | null {
  const m = START.exec(text)
  return m ? { id: m[1]!, path: m[2]!.trim() } : null
}

const NOTE = /<task-notification>([\s\S]*?)<\/task-notification>/g
const field = (body: string, name: string) => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(body)?.[1]?.trim()

export function parseNotification(text: string): Notification[] {
  const out: Notification[] = []
  for (const m of text.matchAll(NOTE)) {
    const body = m[1]!
    const id = field(body, 'task-id')
    const status = field(body, 'status')
    if (!id || !status) continue
    const path = field(body, 'output-file')
    // The summary names the exit code: "exit code 1", "Background command ... failed (exit code 2)".
    const code = /exit code (-?\d+)/.exec(field(body, 'summary') ?? '')?.[1]
    out.push({
      id,
      status: status === 'completed' ? 'done' : status === 'killed' ? 'killed' : 'failed',
      ...(path ? { path } : {}),
      ...(code === undefined ? {} : { exit: Number(code) }),
    })
  }
  return out
}

// CSI, OSC and two-byte escapes; a progress bar's \r keeps only what was drawn last.
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g

export function cleanLine(raw: string): string {
  const text = raw.replace(ANSI, '').replace(/\r+$/, '').replace(/\t/g, '  ')
  const cr = text.lastIndexOf('\r')
  // Other control characters would move the terminal's cursor inside the pane.
  return (cr < 0 ? text : text.slice(cr + 1)).replace(/[\x00-\x08\x0a-\x1f\x7f]/g, '')
}

export function emptyTail(): Tail {
  return { lines: [], partial: '' }
}

// Keeps the last `max` complete lines and the line still being written.
export function appendTail(tail: Tail, chunk: string, max: number): Tail {
  if (chunk === '') return tail
  const parts = (tail.partial + chunk).split('\n')
  const partial = parts.pop()!
  const lines = [...tail.lines, ...parts.map(cleanLine)].slice(-Math.max(0, max))
  return { lines, partial }
}

// The rows to draw: the complete lines and, when it holds text, the partial one.
export function tailRows(tail: Tail, max: number): string[] {
  const last = cleanLine(tail.partial)
  return (last === '' ? tail.lines : [...tail.lines, last]).slice(-Math.max(0, max))
}

// The ranges to read for a file grown from `seen` to `size` bytes. A smaller size means it was truncated.
export function readPlan(seen: number | undefined, size: number): { from: number; ranges: { offset: number; length: number }[] } {
  let from = seen === undefined ? Math.max(0, size - FIRST_READ) : size < seen ? 0 : seen
  const ranges: { offset: number; length: number }[] = []
  for (let at = from; at < size; at += READ_MAX) ranges.push({ offset: at, length: Math.min(READ_MAX, size - at) })
  return { from, ranges }
}

export function firstLine(text: string): string {
  for (const line of text.split('\n')) {
    const clean = cleanLine(line).trim()
    if (clean !== '') return clean
  }
  return ''
}

const ARG_KEYS = ['command', 'file_path', 'path', 'pattern', 'url', 'query', 'description', 'prompt']

// One tool use as `Tool arg`: `Bash npm test`, `Read src/a.ts`.
export function toolLine(tool: string, input: Record<string, unknown> | undefined): string {
  const values = input ?? {}
  const key = ARG_KEYS.find((k) => typeof values[k] === 'string' && values[k] !== '')
  const arg = key ? (values[key] as string) : Object.values(values).find((v): v is string => typeof v === 'string' && v !== '')
  const line = arg === undefined ? '' : firstLine(arg)
  return line === '' ? tool : `${tool} ${line}`
}
