// The stream: one merged log of every task, in the order rearview read the lines, drawn as terminal
// lines with SGR codes. No Pi, Node or DOM imports: the Claude Code mod, the Pi extension and
// scripts/screenshots.ts all call it. Every glyph used here takes one terminal cell.

import { cleanLine } from './parse.ts'
import { codeSpans, langOfCommand, langOfLine, type CodeTone, type Lang } from './syntax.ts'

// A source is one task: a background shell, a subagent or (Pi) a tool call. color is its kind and
// shade: kind index * SHADES + shade (colorOf).
export type Source = { key: string; tag: string; title: string; color: number }
// line: a line of output; tool: a subagent's tool call; end: the row that closes a task; handback: a
// subagent's final report. tag and color are the source's, kept so a row keeps them after its source
// leaves the legend. lang: the source's language, when its command names one.
export type Entry = { at: number; source: string; tag: string; color: number; kind: 'line' | 'tool' | 'end' | 'handback'; text: string; lang?: Lang }
export type From = { key: string; tag: string; color: number; lang?: Lang }
export type View = { sources: Source[]; entries: Entry[] }
export type Level = 'dbg' | 'inf' | 'wrn' | 'err' | 'crt'
// handback: the handback label. read, edit, bash, web: a subagent's tool name.
export type ToolTone = 'read' | 'edit' | 'bash' | 'web'
export type Tone = Level | 'dim' | 'text' | 'handback' | ToolTone | CodeTone

// A source's kind picks its hue, each host's theme key or token for it; tasks of one kind cycle three
// shades: plain, bold, dim.
export type Kind = 'bg' | 'fg' | 'agent' | 'handback'
export const KINDS: readonly Kind[] = ['bg', 'fg', 'agent', 'handback']
export const SHADES = 3
export const colorOf = (kind: Kind, shade: number): number => KINDS.indexOf(kind) * SHADES + (shade % SHADES)
export const kindOf = (color: number): Kind => KINDS[Math.floor(color / SHADES) % KINDS.length]!
export const shadeOf = (color: number): number => color % SHADES
export type Style = {
  fg: (tone: Tone, s: string) => string
  source: (color: number, s: string) => string
  bold: (s: string) => string
  /** Absent: URLs stay plain. */
  underline?: (s: string) => string
}
export type StreamOptions = { rows?: number; width?: (s: string) => number }

// Entries kept across all tasks; the oldest go first.
export const BUFFER = 200
export const ROWS = 10
const TAG_MAX = 12

const SGR = /\x1b\[[0-9;]*m/g
const ZERO = /^[\p{Mn}\p{Me}\p{Cc}\u{200b}-\u{200f}\u{fe00}-\u{fe0f}]$/u
const PICTO = /^\p{Extended_Pictographic}$/u
// Emoji a terminal draws as a picture on its own (`✅`, `❌`, `⭐`, `⏳`): two cells. `❤`, `✓`, `⚠`, `➜` are text.
const EMOJI = /^\p{Emoji_Presentation}$/u

// East Asian wide and fullwidth letters and emoji take two cells, marks and joiners none, as wcwidth has it.
function charCells(ch: string): number {
  if (ZERO.test(ch)) return 0
  if (EMOJI.test(ch)) return 2
  const c = ch.codePointAt(0)!
  if (
    (c >= 0x1100 && c <= 0x115f) || (c >= 0x2e80 && c <= 0xa4cf && c !== 0x303f) || (c >= 0xac00 && c <= 0xd7a3) ||
    (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe4f) || (c >= 0xff00 && c <= 0xff60) || (c >= 0xffe0 && c <= 0xffe6) ||
    (c >= 0x1f000 && PICTO.test(ch)) || (c >= 0x20000 && c <= 0x3fffd)
  ) return 2
  return 1
}

// Grapheme clusters, the units a terminal draws: `❤️`, `👨‍👩‍👧` and a flag are one each. Code points
// where Intl.Segmenter is missing; whether the mod runtime has it is unconfirmed.
let segmenter: { segment: (s: string) => Iterable<{ segment: string }> } | null | undefined
export function graphemes(s: string): string[] {
  return Array.from(eachGrapheme(s))
}

// Lazy, so a cut reads only as far as the row reaches.
function eachGrapheme(s: string): Iterable<string> {
  if (segmenter === undefined) {
    try {
      segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    } catch {
      segmenter = null
    }
  }
  const seg = segmenter
  if (!seg) return s
  return { *[Symbol.iterator]() { for (const x of seg.segment(s)) yield x.segment } }
}

const REGIONAL = /^[\u{1f1e6}-\u{1f1ff}]$/u
// A cluster of several code points with an emoji in it (`❤️`, `1️⃣`, a flag, a skin tone, a ZWJ family)
// draws as one 2-cell glyph; otherwise the widest code point counts.
function clusterCells(g: string): number {
  const cps = [...g]
  if (cps.length === 1) return charCells(g)
  if (g.includes('\u{fe0f}') || g.includes('\u{200d}') || cps.some((c) => REGIONAL.test(c) || PICTO.test(c))) return 2
  return Math.max(0, ...cps.map(charCells))
}

// Printable ASCII is one cell a character, with no segmenting; one code point is one cluster.
const ASCII = /^[\x20-\x7e]*$/
export function cells(s: string): number {
  s = s.replace(SGR, '')
  if (ASCII.test(s)) return s.length
  if (s.length <= 2 && [...s].length === 1) return charCells(s)
  return graphemes(s).reduce((n, g) => n + clusterCells(g), 0)
}

type Measure = (s: string) => number

// Tabs become one space: each host counts a tab its own way.
export function cut(text: string, width: number, w: Measure = cells): string {
  text = text.replace(/\t/g, ' ')
  if (width <= 0) return ''
  // A running total per grapheme cluster, read only as far as the row reaches: measuring the whole
  // prefix per character took 79 ms per row at 3000 columns, and a sum over code points miscounts
  // `❤️` or a ZWJ family. Never cuts a cluster.
  const dots = w('…')
  let out = ''
  let used = 0
  // The longest prefix that still leaves room for `…`.
  let fit = ''
  let fitUsed = 0
  for (const ch of eachGrapheme(text)) {
    const n = w(ch)
    if (used + n > width) return fitUsed + dots <= width ? `${fit}…` : fit
    out += ch
    used += n
    if (used + dots <= width) [fit, fitUsed] = [out, used]
  }
  return out
}

export function duration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`
  return `${Math.floor(s / 3600)}h ${Math.floor(s / 60) % 60}m`
}

// HH:MM:SS.mmm in local time: when rearview first read the line, since output files carry no times.
export function clock(ms: number): string {
  const d = new Date(ms)
  const p = (n: number, k = 2) => String(n).padStart(k, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`
}

export function lastCommand(command: string): string {
  const parts: string[] = []
  let quote = ''
  let at = 0
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!
    if (quote) {
      if (c === quote) quote = ''
    } else if (c === '"' || c === "'") quote = c
    else if (command.startsWith('||', i)) {
      parts.push(command.slice(at, i))
      at = command.length
      break
    } else if (c === ';' || command.startsWith('&&', i)) {
      parts.push(command.slice(at, i))
      at = i + (c === ';' ? 1 : 2)
      i = at - 1
    }
  }
  parts.push(command.slice(at))
  return parts.map((p) => p.trim()).filter(Boolean).at(-1) ?? command
}

const RUNNERS = new Set(['npm', 'pnpm', 'yarn', 'bun', 'npx', 'bunx', 'pnpx', 'deno', 'make', 'just', 'cargo', 'go', 'dotnet', 'mvn', 'gradle'])
const SKIP = new Set(['run', 'exec', 'x', 'task', '--', '-s', '--silent'])

// The short name of a command: `dev` for `npm run dev`, `test` for `npm test`, `pytest` for `pytest -x`.
// Of a chain (`cd web && npm run build`) the last command names it; what follows `||` is a fallback
// (`|| exit 1`, `|| true`) and names nothing. Separators inside quotes belong to an argument.
export function sourceTag(command: string): string {
  command = lastCommand(command)
  const words = command.trim().split(/\s+/).filter((x) => !/^\w+=/.test(x))
  let i = 0
  const base = (s: string) => s.split(/[\\/]/).pop() ?? s
  if (words.length > 1 && RUNNERS.has(base(words[0]!))) {
    i = 1
    while (i < words.length - 1 && (SKIP.has(words[i]!) || words[i]!.startsWith('-'))) i++
  }
  const tag = base(words[i] ?? '').replace(/^[^\w]+/, '')
  return [...(tag || command.trim() || '?')].slice(0, TAG_MAX).join('')
}

const NAMES = 'DBG|DEBUG|INF|INFO|WRN|WARN|WARNING|ERR|ERROR|CRT|CRIT|CRITICAL|FATAL'
// A bare level word counts only in capitals (`WRN`, `ERROR`): "more info here" has none. Any case
// counts when marked: `[warn]`, `level=error`, `error:` at the line's start. Never inside a word.
const BARE = new RegExp(`(?<![A-Za-z0-9_])(${NAMES})(?![A-Za-z0-9_])`)
const MARKED = [
  new RegExp(`(?<=\\[)(${NAMES})(?=\\])`, 'i'),
  new RegExp(`(?<=\\blevel=["']?)(${NAMES})(?![A-Za-z0-9_])`, 'i'),
  new RegExp(`^\\s*(${NAMES})(?=:)`, 'i'),
]
const BARE_WORD = new RegExp(`^(?:${NAMES})$`)
const LEVELS: Record<string, Level> = {
  dbg: 'dbg', debug: 'dbg', inf: 'inf', info: 'inf', wrn: 'wrn', warn: 'wrn', warning: 'wrn',
  err: 'err', error: 'err', crt: 'crt', crit: 'crt', critical: 'crt', fatal: 'crt',
}

export function levelOf(line: string): { level: Level; index: number; length: number } | undefined {
  const m = [BARE, ...MARKED].map((re) => re.exec(line)).filter((x) => x !== null).sort((a, b) => a!.index - b!.index)[0]
  return m ? { level: LEVELS[m[1]!.toLowerCase()]!, index: m.index, length: m[1]!.length } : undefined
}

export type Mark = Tone | 'url'
// `bold`: a level word and a red, yellow or green highlight word, drawn bold as the approved board does;
// durations and URLs are not.
export type Highlight = { index: number; length: number; mark: Mark; bold?: boolean }

// Words a tool prints that say how it went. Whole words only: a match needs no letter, digit or _ on
// either side, so `errorHandler`, `warnings` and `unready` stay plain; `AssertionError` is one word
// ending in Error and matches whole.
// Inside a path or a flag a word names a file or an option (`src/utils/warn.ts`, `--fail-on-warn`,
// `ready-check`), so a `.` or `-` before it, or a `-` or a `.` plus a word character after it, keeps
// it plain. A `/` beside it keeps it plain too unless the other side is a count or another highlight
// word (`3 passed/1 failed`); `slashOk` checks that. A symbol needs no letter or digit beside it:
// `1920×1080` stays plain.
const W = '(?<![A-Za-z0-9_.-])'
const E = '(?![A-Za-z0-9_-]|\\.[A-Za-z0-9_])'
const S = (chars: string) => `(?<![A-Za-z0-9])[${chars}](?![A-Za-z0-9])`
const HIGHLIGHTS: [RegExp, Mark][] = [
  // URLs first: a word inside one (`/runs/42/failed`, `?status=error`) is part of the address.
  [/https?:\/\/[^\s<>"'`]*[^\s<>"'`.,;:!?)\]}]/g, 'url'],
  [new RegExp(`${W}(?:error|Error|failed|FAIL|FAILED|failure|FAILURE|[A-Za-z0-9_]*Error|TS\\d{4})${E}|${W}ERR!|${S('✗×')}`, 'g'), 'err'],
  [new RegExp(`${W}(?:warn|warning|WARN|deprecated)${E}`, 'g'), 'wrn'],
  [new RegExp(`${W}(?:PASS|passed|ready|success|succeeded|SUCCESS|SUCCESSFUL)${E}|${S('✓')}`, 'g'), 'inf'],
  // Not the tail of a version: `v1.0.6s` has a dot before `6s`.
  [new RegExp(`(?<![A-Za-z0-9_.])\\d+(?:\\.\\d+)?\\s?m?s${E}`, 'g'), 'dim'],
]

const WORD_MARKS = new Set<Mark>(['err', 'wrn', 'inf'])
const isWord = (token: string) => HIGHLIGHTS.slice(1, 4).some(([re]) => [...token.matchAll(re)].some((m) => m[0] === token))

// The token on the other side of a `/` next to a match is a count or a highlight word, and ends at a
// space or the line's edge: then the `/` joins two results (`3 passed/1 failed`). A token that ends
// at another `/` is a path part (`/jobs/123/failed`). The walks read only the token, never the prefix.
const isSpace = (c: string | undefined) => c === undefined || /\s/.test(c)
function slashOk(line: string, a: number, b: number): boolean {
  const side = (token: string) => /^\d+$/.test(token) || isWord(token)
  if (line[a - 1] === '/') {
    let i = a - 2
    while (i >= 0 && !isSpace(line[i]) && line[i] !== '/') i--
    if (line[i] === '/' || !side(line.slice(i + 1, a - 1))) return false
  }
  if (line[b] === '/') {
    let j = b + 1
    while (j < line.length && !isSpace(line[j]) && line[j] !== '/') j++
    if (line[j] === '/' || !side(line.slice(b + 1, j))) return false
  }
  return true
}

// The spans of a line to mark, sorted and never overlapping: the level word first, then each rule in
// order; a span that overlaps one already taken is dropped.
export function highlights(line: string): Highlight[] {
  const out: Highlight[] = []
  const lv = levelOf(line)
  if (lv) out.push({ index: lv.index, length: lv.length, mark: lv.level, bold: true })
  for (const [re, mark] of HIGHLIGHTS) {
    for (const m of line.matchAll(re)) {
      // A bare level word is levelOf's, which marks only the first: a second `WARN` draws plain.
      if (BARE_WORD.test(m[0])) continue
      const a = m.index
      const b = a + m[0].length
      if (WORD_MARKS.has(mark) && !slashOk(line, a, b)) continue
      if (b > a && !out.some((h) => a < h.index + h.length && h.index < b)) out.push({ index: a, length: b - a, mark, ...(mark === 'err' || mark === 'wrn' || mark === 'inf' ? { bold: true } : {}) })
    }
  }
  return out.sort((x, y) => x.index - y.index)
}

// Appends and keeps the newest BUFFER entries.
export function push(entries: readonly Entry[], add: readonly Entry[]): Entry[] {
  return add.length === 0 ? [...entries] : [...entries, ...add].slice(-BUFFER)
}

// A source's language: what its command prints (`cat a.ts`, `git diff`).
export const langOf = (command: string): Lang | undefined => langOfCommand(lastCommand(command))

export const entry = (from: From, kind: Entry['kind'], text: string, at: number): Entry => ({ at, source: from.key, tag: from.tag, color: from.color, kind, text })
// A blank line would draw as an empty row at the bottom of the stream, so none enters the log.
export const lineEntries = (from: From, lines: readonly string[], at: number): Entry[] =>
  lines.map(cleanLine).filter((l) => l.trim() !== '').map((l) => ({ ...entry(from, 'line', l, at), ...(from.lang ? { lang: from.lang } : {}) }))

// `── npm run build exited 1 after 6s ──`, `── npm test done after 7s ──`.
// Without `ms` the row names no age: a foreground call's transcript rows carry no times.
export function endText(title: string, status: string, exit: number | undefined, ms?: number): string {
  return `── ${title} ${exit ? `exited ${exit}` : status}${ms === undefined ? '' : ` after ${duration(ms)}`} ──`
}

// The first shade of the kind no current source of that kind holds; past three, they start over.
export function nextColor(sources: readonly { color: number }[], kind: Kind): number {
  const same = sources.filter((s) => kindOf(s.color) === kind)
  const used = new Set(same.map((s) => shadeOf(s.color)))
  for (let shade = 0; shade < SHADES; shade++) if (!used.has(shade)) return colorOf(kind, shade)
  return colorOf(kind, same.length)
}

// A subagent's tool name and its tone; any other tool's name is bold alone.
const TOOL_TONE: Record<string, ToolTone> = {
  read: 'read', grep: 'read', glob: 'read', find: 'read', ls: 'read',
  edit: 'edit', write: 'edit', multiedit: 'edit', notebookedit: 'edit',
  bash: 'bash', webfetch: 'web', websearch: 'web',
}

// Highlights and syntax of one line. Highlight words win: a syntax span loses the parts they cover.
function lineSpans(line: string, lang: Lang | undefined): Highlight[] {
  const hs = highlights(line)
  const code = lang ?? langOfLine(line)
  if (!code) return hs
  const out = [...hs]
  for (const s of codeSpans(line, code)) {
    let a = s.index
    const end = s.index + s.length
    for (const h of hs) {
      if (h.index + h.length <= a || h.index >= end) continue
      if (h.index > a) out.push({ index: a, length: h.index - a, mark: s.tone, ...(s.bold ? { bold: true } : {}) })
      a = Math.max(a, h.index + h.length)
    }
    if (a < end) out.push({ index: a, length: end - a, mark: s.tone, ...(s.bold ? { bold: true } : {}) })
  }
  return out.sort((x, y) => x.index - y.index)
}

const HIGHLIGHT_MARGIN = 256

function message(e: Entry, style: Style, width: number, w: Measure): string {
  if (e.kind === 'end') return style.fg('dim', cut(e.text, width, w))
  if (e.kind === 'handback') {
    const text = cut(`handback: ${e.text}`, width, w)
    return text.startsWith('handback:') ? style.bold(style.fg('handback', 'handback:')) + text.slice(9) : text
  }
  if (e.kind === 'tool') {
    const text = cut(e.text, width, w)
    const name = /^[A-Za-z_][\w-]*/.exec(e.text)?.[0]
    if (!name || !text.startsWith(name) || (text.length > name.length && text[name.length] === '…')) return text
    const tone = TOOL_TONE[name.toLowerCase()]
    return style.bold(tone ? style.fg(tone, name) : name) + text.slice(name.length)
  }
  const text = cut(e.text, width, w)
  // Spans come from the uncut text, so `errorHandlerFactory` cut to `error…` stays plain; a word span
  // that crosses the cut is dropped, a URL span is clipped and stays underlined. Only the shown part
  // plus a margin is read, never a whole long line.
  const kept = text !== e.text && text.endsWith('…') ? text.length - 1 : text.length
  const spans = lineSpans(e.text.slice(0, kept + HIGHLIGHT_MARGIN), e.lang)
    .filter((h) => h.index < kept && (h.mark === 'url' || h.index + h.length <= kept))
    .map((h) => ({ ...h, length: Math.min(h.length, kept - h.index) }))
  let out = ''
  let at = 0
  for (const h of spans) {
    const word = text.slice(h.index, h.index + h.length)
    out += text.slice(at, h.index) + (h.mark === 'url' ? (style.underline ?? ((s: string) => s))(word) : h.bold ? style.bold(style.fg(h.mark, word)) : style.fg(h.mark, word))
    at = h.index + h.length
  }
  return out + text.slice(at)
}

function titleRow(view: View, width: number, style: Style, w: Measure): string {
  const name = cut('rearview', width, w)
  let left = style.bold(name)
  let used = w(name)
  const room = width
  for (const s of view.sources) {
    // Sources sit two spaces apart, in their kind's colour and shade.
    const item = s.title
    if (used + 2 + w(item) > room) {
      if (used + 2 <= room) {
        left += ' ' + style.fg('dim', '…')
        used += 2
      }
      break
    }
    left += '  ' + style.source(s.color, item)
    used += 2 + w(item)
  }
  return left
}

// The title row and the newest `rows` entries; with no source, `No background tasks.`
export function streamLines(view: View, width: number, style: Style, options: StreamOptions = {}): string[] {
  const w = options.width ?? cells
  const rows = Math.max(1, options.rows ?? ROWS)
  if (width <= 0) return []
  // The mockup's dim dashed rule above the title: a Box border would draw all four sides.
  const rule = style.fg('dim', '╌'.repeat(width))
  if (view.sources.length === 0) return [rule, titleRow(view, width, style, w), style.fg('dim', cut('No background tasks.', width, w))]
  const shown = view.entries.slice(-rows)
  const tagW = Math.min(TAG_MAX, Math.max(0, ...shown.map((e) => w(e.tag))))
  // The time goes first when the row is narrow, then the tag.
  const time = width >= 12 + 1 + tagW + 1 + 10
  const tagged = width >= tagW + 1 + 10
  const out = [rule, titleRow(view, width, style, w)]
  for (const e of shown) {
    let row = ''
    let used = 0
    if (time) {
      row += style.fg('dim', clock(e.at)) + ' '
      used += 13
    }
    if (tagged) {
      const tag = cut(e.tag, tagW, w)
      row += style.source(e.color, tag + ' '.repeat(Math.max(0, tagW - w(tag)))) + ' '
      used += tagW + 1
    }
    out.push(row + message(e, style, width - used, w))
  }
  return out
}

// The collapsed band's ticker: the newest line, then the errors in the buffer.
export function ticker(view: View): string {
  const last = view.entries.at(-1)
  if (!last) return view.sources.length ? 'rearview' : 'rearview: No background tasks.'
  const count = (l: Level) => view.entries.filter((e) => e.kind === 'line' && levelOf(e.text)?.level === l).length
  const errs = [count('err') && `${count('err')} ERR`, count('crt') && `${count('crt')} CRT`].filter(Boolean).join(' ')
  const text = last.kind === 'handback' ? `handback: ${last.text}` : last.text
  return `rearview ${clock(last.at)} ${last.tag} ${text}${errs ? ` · ${errs}` : ''}`
}

// A Style that marks each tone and source with its own SGR code, and the parser that turns a marked
// line back into runs, for a host that draws styled text runs (Claude Code's Text).
// The new tones take SGR numbers no terminal draws (60-71): only runs() reads these lines.
const TONE_SGR: Record<Tone, number> = {
  dbg: 90, inf: 32, wrn: 33, err: 31, crt: 41, dim: 2, text: 37,
  handback: 60, read: 61, edit: 62, bash: 63, web: 64, kw: 65, str: 66, num: 67, type: 68, comment: 69, add: 70, del: 71,
}
const SGR_TONE = new Map(Object.entries(TONE_SGR).map(([k, v]) => [v, k as Tone]))
export const markStyle: Style = {
  fg: (tone, s) => `\x1b[${TONE_SGR[tone]}m${s}\x1b[0m`,
  source: (color, s) => `\x1b[38;5;${color}m${s}\x1b[0m`,
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
  underline: (s) => `\x1b[4m${s}\x1b[0m`,
}

export type Run = { text: string; tone?: Tone; source?: number; bold?: boolean; underline?: boolean }

export function runs(line: string): Run[] {
  const out: Run[] = []
  let tone: Tone | undefined
  let source: number | undefined
  let bold = false
  let underline = false
  for (const part of line.split(/(\x1b\[[0-9;]*m)/)) {
    const sgr = /^\x1b\[([0-9;]*)m$/.exec(part)
    if (!sgr) {
      if (part) out.push({ text: part, ...(tone ? { tone } : {}), ...(source === undefined ? {} : { source }), ...(bold ? { bold } : {}), ...(underline ? { underline } : {}) })
      continue
    }
    const codes = (sgr[1] || '0').split(';').map(Number)
    if (codes[0] === 38 && codes[1] === 5) source = codes[2]
    else for (const c of codes) {
      if (c === 0) [tone, source, bold, underline] = [undefined, undefined, false, false]
      else if (c === 1) bold = true
      else if (c === 4) underline = true
      else if (SGR_TONE.has(c)) tone = SGR_TONE.get(c)
    }
  }
  return out
}
