// The pane drawn as terminal lines with SGR codes, in two designs: "cards" (a rounded box per task)
// and "rail" (a coloured bar down each task). No Pi, Node or DOM imports: the Claude Code mod, the Pi
// extension and scripts/screenshots.ts all call it. Every glyph used here takes one terminal cell.

export type Variant = 'cards' | 'rail'
export type Status = 'running' | 'failed' | 'killed' | 'done'
// kind is 'bash' for a shell, else the agent type ('Explore'). lines are the output or tool calls.
// exit, when known, shows in a finished task's header; else its status word does.
export type Task = { kind: string; title: string; status: Status; exit?: number; startedAt: number; endedAt?: number; lines: string[] }
export type Tone = 'run' | 'fail' | 'done' | 'agent' | 'text' | 'dim'
export type Style = {
  fg: (tone: Tone, s: string) => string
  badge: (tone: Tone, s: string) => string
  bold: (s: string) => string
}
// tail caps every task's lines; bashLines and agentLines (10 and 5) cap a shell's and an agent's.
// maxTasks and maxLines (10 and 40) cap the pane: the tasks left out show as one "+N more" row.
// heading: false leaves out the title row, for a host that draws its own. width measures a string
// in terminal cells as the host does (Pi passes pi-tui's visibleWidth); it defaults to cells.
export type PaneOptions = {
  now?: number
  tail?: number
  bashLines?: number
  agentLines?: number
  maxTasks?: number
  maxLines?: number
  heading?: boolean
  width?: (s: string) => number
}
export const MAX_TASKS = 10
export const MAX_LINES = 40

const SGR = /\x1b\[[0-9;]*m/g
const ZERO = /^[\p{Mn}\p{Me}\p{Cc}\u{200b}-\u{200f}\u{fe00}-\u{fe0f}]$/u
const PICTO = /^\p{Extended_Pictographic}$/u

// East Asian wide and fullwidth letters and emoji take two cells, marks and joiners none, as wcwidth has it.
function charCells(ch: string): number {
  if (ZERO.test(ch)) return 0
  const c = ch.codePointAt(0)!
  if (
    (c >= 0x1100 && c <= 0x115f) || (c >= 0x2e80 && c <= 0xa4cf && c !== 0x303f) || (c >= 0xac00 && c <= 0xd7a3) ||
    (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe4f) || (c >= 0xff00 && c <= 0xff60) || (c >= 0xffe0 && c <= 0xffe6) ||
    (c >= 0x1f000 && PICTO.test(ch)) || (c >= 0x20000 && c <= 0x3fffd)
  ) return 2
  return 1
}

export const cells = (s: string): number => [...s.replace(SGR, '')].reduce((n, ch) => n + charCells(ch), 0)

type Measure = (s: string) => number

// Tabs become one space: each host counts a tab its own way.
const flat = (s: string) => s.replace(/\t/g, ' ')

function cut(text: string, width: number, w: Measure): string {
  text = flat(text)
  if (width <= 0) return ''
  if (w(text) <= width) return text
  let out = ''
  for (const ch of text) {
    if (w(out + ch + '…') > width) break
    out += ch
  }
  return w(out + '…') <= width ? `${out}…` : out
}

export function duration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`
  return `${Math.floor(s / 3600)}h ${Math.floor(s / 60) % 60}m`
}

const isBad = (t: Task) => t.status === 'failed' || t.status === 'killed'
const tailMax = (t: Task, o: PaneOptions) => Math.max(0, Math.min(o.tail ?? Infinity, t.kind === 'bash' ? (o.bashLines ?? 10) : (o.agentLines ?? 5)))
const tailOf = (t: Task, o: PaneOptions) => t.lines.slice(Math.max(0, t.lines.length - tailMax(t, o)))
const toneOf = (t: Task): Tone => (t.status === 'running' ? (t.kind === 'bash' ? 'run' : 'agent') : isBad(t) ? 'fail' : 'done')
// A non-zero exit code says more than the status word; a zero one says no more than "done".
const when = (t: Task, now: number) =>
  t.status === 'running' ? duration(now - t.startedAt) : `${t.exit ? `exit ${t.exit}` : t.status} · ${duration(now - (t.endedAt ?? now))} ago`

// The right side is cut first only when it alone does not fit.
function spread(left: string, right: string, width: number, w: Measure, fmtLeft: (s: string) => string, fmtRight: (s: string) => string): string {
  const r = cut(right, Math.max(0, width - 2), w)
  const l = cut(left, Math.max(0, width - w(r) - 1), w)
  return `${fmtLeft(l)}${' '.repeat(Math.max(0, width - w(l) - w(r)))}${fmtRight(r)}`
}

function title(tasks: Task[], width: number, style: Style, w: Measure): string {
  const n = (...s: Status[]) => tasks.filter((t) => s.includes(t.status)).length
  const counts = [n('running') && `${n('running')} running`, n('failed', 'killed') && `${n('failed', 'killed')} failed`, n('done') && `${n('done')} done`].filter(Boolean).join(' · ')
  return spread('Rearview', counts, width, w, style.bold, (s) => style.fg('dim', s))
}

function card(t: Task, width: number, style: Style, now: number, o: PaneOptions, w: Measure): string[] {
  const failed = isBad(t)
  const ended = t.status !== 'running'
  // Too narrow for a box: the badge alone.
  if (width < 5) return [style.badge(toneOf(t), cut(t.kind.toUpperCase(), width, w))]
  const edge = (s: string) => style.fg(failed ? 'fail' : 'dim', s)
  const inner = width - 4
  // The badge keeps at least a third of the row for the title and the age.
  const badge = ` ${cut(t.kind.toUpperCase(), Math.max(1, Math.floor((inner * 2) / 3) - 2), w)} `
  const rest = inner - w(badge) - 1
  const head = rest > 0
    ? `${style.badge(toneOf(t), badge)} ${spread(t.title, when(t, now), rest, w, (s) => style.fg(ended ? 'dim' : 'text', s), (s) => style.fg(failed ? 'fail' : 'dim', s))}`
    : style.badge(toneOf(t), cut(badge, inner, w))
  const row = (s: string) => `${edge('│')} ${s}${' '.repeat(Math.max(0, inner - w(s)))} ${edge('│')}`
  return [
    edge(`╭${'─'.repeat(width - 2)}╮`),
    row(head),
    ...tailOf(t, o).map((l) => row(style.fg(ended ? 'dim' : 'text', cut(l, inner, w)))),
    edge(`╰${'─'.repeat(width - 2)}╯`),
  ]
}

function rail(t: Task, width: number, style: Style, now: number, o: PaneOptions, w: Measure): string[] {
  const ended = t.status !== 'running'
  // Too narrow for the bar: the title alone.
  if (width < 3) return [style.fg(ended ? 'dim' : 'text', cut(t.title, width, w))]
  const bar = style.fg(toneOf(t) === 'agent' ? 'run' : toneOf(t), '▎') + ' '
  const inner = width - 2
  const right = (s: string) => style.fg(isBad(t) ? 'fail' : 'dim', s)
  const head = spread(t.title, `${t.kind} · ${when(t, now)}`, inner, w, (s) => style.bold(style.fg(ended ? 'dim' : 'text', s)), right)
  return [bar + head, ...tailOf(t, o).map((l) => bar + style.fg(ended ? 'dim' : 'text', cut(l, inner, w)))]
}

// The tasks shown when not all fit: running ones first, then the newest; drawn in start order.
function rank(tasks: Task[]): number[] {
  return tasks
    .map((t, i) => i)
    .sort((a, b) => Number(tasks[b]!.status === 'running') - Number(tasks[a]!.status === 'running') || tasks[b]!.startedAt - tasks[a]!.startedAt || b - a)
}

export function paneLines(tasks: Task[], width: number, variant: Variant, style: Style, options: PaneOptions = {}): string[] {
  const now = options.now ?? Date.now()
  const w = options.width ?? cells
  const maxTasks = options.maxTasks ?? MAX_TASKS
  const maxLines = options.maxLines ?? MAX_LINES
  const draw = (t: Task, o: PaneOptions) => (variant === 'cards' ? card(t, width, style, now, o, w) : rail(t, width, style, now, o, w))
  const out = options.heading === false ? [] : [title(tasks, width, style, w)]
  if (variant === 'rail' && out.length) out.push(style.fg('dim', '─'.repeat(width)))
  // A rail task takes one blank row above it; counted for each, so the cap holds either way.
  const gap = variant === 'rail' ? 1 : 0
  const picked = new Map<number, string[]>()
  let used = out.length
  for (const i of rank(tasks)) {
    if (picked.size >= maxTasks) break
    const t = tasks[i]!
    const lines = draw(t, options)
    // Room stays for the "+N more" row when tasks are left out.
    const more = picked.size + 1 < tasks.length ? 1 : 0
    if (used + gap + lines.length + more <= maxLines) {
      picked.set(i, lines)
      used += gap + lines.length
    } else if (picked.size === 0) {
      // The first task always shows: its tail is cut to the rows left.
      const head = draw({ ...t, lines: [] }, options).length
      const tail = Math.max(0, maxLines - used - gap - more - head)
      const short = draw(t, { ...options, tail: Math.min(tail, options.tail ?? Infinity) })
      picked.set(i, short)
      used += gap + short.length
    }
  }
  for (const i of [...picked.keys()].sort((a, b) => a - b)) {
    if (variant === 'rail' && out.length) out.push('')
    out.push(...picked.get(i)!)
  }
  if (picked.size < tasks.length) out.push(style.fg('dim', cut(`+${tasks.length - picked.size} more`, width, w)))
  return out
}

// A Style that marks each tone with its own SGR code, and the parser that turns a marked line back
// into runs, for a host that draws styled text runs (Claude Code's Text) instead of terminal codes.
const TONE_SGR: Record<Tone, number> = { run: 33, fail: 31, done: 32, agent: 34, text: 37, dim: 90 }
const SGR_TONE = new Map(Object.entries(TONE_SGR).map(([k, v]) => [v, k as Tone]))
export const markStyle: Style = {
  fg: (tone, s) => `\x1b[${TONE_SGR[tone]}m${s}\x1b[39m`,
  badge: (tone, s) => `\x1b[7;${TONE_SGR[tone]};1m${s}\x1b[27;39;22m`,
  bold: (s) => `\x1b[1m${s}\x1b[22m`,
}

export type Run = { text: string; tone?: Tone; bold?: boolean; inverse?: boolean }

export function runs(line: string): Run[] {
  const out: Run[] = []
  let tone: Tone | undefined
  let bold = false
  let inverse = false
  for (const part of line.split(/(\x1b\[[0-9;]*m)/)) {
    const sgr = /^\x1b\[([0-9;]*)m$/.exec(part)
    if (!sgr) {
      if (part) out.push({ text: part, ...(tone ? { tone } : {}), ...(bold ? { bold } : {}), ...(inverse ? { inverse } : {}) })
      continue
    }
    for (const c of (sgr[1] || '0').split(';').map(Number)) {
      if (c === 0) [tone, bold, inverse] = [undefined, false, false]
      else if (c === 1) bold = true
      else if (c === 22) bold = false
      else if (c === 7) inverse = true
      else if (c === 27) inverse = false
      else if (c === 39) tone = undefined
      else if (SGR_TONE.has(c)) tone = SGR_TONE.get(c)
    }
  }
  return out
}
