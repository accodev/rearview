// Renders the stream into PNGs under the given directory, with the screenshot trick of
// accodev/pullywog: claude/stream.ts draws terminal lines on fixed made-up tasks, this script lays them
// into scenes, turns them into an HTML page of monospace cells, and a headless browser takes the picture.
//
//   node --experimental-strip-types --no-warnings scripts/screenshots.ts <out-dir>
//
// CHROME names a Chromium browser; otherwise google-chrome, chromium, Edge on Windows, or Firefox.

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { cells, streamLines, ticker, colorOf, kindOf, shadeOf, type Entry, type Kind, type Source, type Style, type Tone, type View } from '../claude/stream.ts'

type Layer = { row: number; col: number; lines: string[] }
type Scene = { columns: number; rows: string[]; layers?: Layer[] }

// Everblush, the scheme of hairline's README images. Its bright black (#2D3437) hides dim text on
// the background in a small image: the images use a lighter one.
const PALETTE = [
  '#232A2D', '#E57474', '#8CCF7E', '#E5C76B', '#67B0E8', '#C47FD5', '#6CBFBF', '#B3B9B8',
  '#6B7375', '#EF7E7E', '#96D988', '#F4D67A', '#71BAF2', '#CE89DF', '#67CBE7', '#BDC3C2',
]
const FG = '#DADADA'
const BG = '#141B1E'
const CELL_W = 8 // Maple Mono at 10 pt, as in Windows Terminal
const CELL_H = 18
const PAD_X = 16
const PAD_Y = 14

const outDir = resolve(process.argv[2] ?? 'screenshots')

// The 256-color cube and gray ramp, for the card's fill (236).
function color256(n: number): string {
  if (n < 16) return PALETTE[n]!
  if (n >= 232) {
    const v = 8 + (n - 232) * 10
    return `rgb(${v},${v},${v})`
  }
  const c = n - 16
  const step = (x: number) => (x ? 55 + x * 40 : 0)
  return `rgb(${step(Math.floor(c / 36))},${step(Math.floor(c / 6) % 6)},${step(c % 6)})`
}

// Maple Mono has no ⬤: a browser takes it from a wider fallback font and shifts the rest of the
// row, where a terminal fits it in one cell. ● has the same look and fits.
const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/⬤/g, '●')

// A line of text with SGR codes as HTML spans; OSC 8 links draw as their text.
function ansiToHtml(line: string): string {
  const bare = line.replace(/\x1b\]8;[^\x1b\x07]*(?:\x07|\x1b\\)/g, '')
  let fg: string | null = null
  let bg: string | null = null
  let bold = false
  let underline = false
  let faint = false
  let html = ''
  for (const part of bare.split(/(\x1b\[[0-9;]*m)/)) {
    const sgr = /^\x1b\[([0-9;]*)m$/.exec(part)
    if (!sgr) {
      if (!part) continue
      const style = [fg && `color:${fg}`, bg && `background:${bg}`, bold && 'font-weight:700', faint && 'opacity:.62', underline && 'text-decoration:underline'].filter(Boolean).join(';')
      html += style ? `<span style="${style}">${escape(part)}</span>` : escape(part)
      continue
    }
    const codes = (sgr[1] || '0').split(';').map(Number)
    for (let i = 0; i < codes.length; i++) {
      const c = codes[i]!
      if (c === 0) [fg, bg, bold, underline, faint] = [null, null, false, false, false]
      else if (c === 2) faint = true
      else if (c === 4) underline = true
      else if (c === 24) underline = false
      else if (c === 1) bold = true
      else if (c === 22) [bold, faint] = [false, false]
      else if (c >= 30 && c <= 37) fg = PALETTE[c - 30]!
      else if (c >= 90 && c <= 97) fg = PALETTE[c - 90 + 8]!
      else if (c === 39) fg = null
      else if (c >= 40 && c <= 47) bg = PALETTE[c - 40]!
      else if (c >= 100 && c <= 107) bg = PALETTE[c - 100 + 8]!
      else if (c === 49) bg = null
      else if (c === 38 || c === 48) {
        // 38;5;n and 48;5;n pick from 256 colors, 38;2;r;g;b and 48;2;r;g;b give the color.
        const rgb = codes[i + 1] === 2
        const value = rgb ? `rgb(${codes[i + 2]},${codes[i + 3]},${codes[i + 4]})` : color256(codes[i + 2]!)
        if (c === 38) fg = value
        else bg = value
        i += rgb ? 4 : 2
      }
    }
  }
  return html
}

const heightOf = (scene: Scene) => Math.max(scene.rows.length, ...(scene.layers ?? []).map((l) => l.row + l.lines.length))

// One picture: rows of text, and boxes of text laid over them at a row and column.
function page(scene: Scene): string {
  const pre = (lines: string[], attrs = '') => `<pre${attrs}>${lines.map(ansiToHtml).join('\n')}</pre>`
  // A span's background covers the whole cell height, as a terminal fills it, with no seam between rows.
  const css = [
    `html, body { margin: 0; background: ${BG}; }`,
    `.term { position: relative; padding: ${PAD_Y}px ${PAD_X}px; width: ${scene.columns * CELL_W}px; height: ${heightOf(scene) * CELL_H}px; }`,
    `pre { margin: 0; font: 13.3px/${CELL_H}px 'Maple Mono NF', 'Maple Mono', 'Cascadia Mono', monospace; color: ${FG}; white-space: pre; }`,
    `pre span { display: inline-block; height: ${CELL_H}px; vertical-align: top; }`,
    '.layer { position: absolute; }',
  ].join('\n')
  const over = (scene.layers ?? []).map((l) => pre(l.lines, ` class="layer" style="top:${PAD_Y + l.row * CELL_H}px;left:${PAD_X + l.col * CELL_W}px"`)).join('')
  return `<!doctype html><meta charset="utf-8"><style>${css}</style><div class="term">${pre(scene.rows)}${over}</div>`
}

// ---------- The scenes, on made-up tasks ----------

const ESC = '\x1b'
const dim = (s: string) => `${ESC}[90m${s}${ESC}[39m`
const bold = (s: string) => `${ESC}[1m${s}${ESC}[22m`
// The theme keys' colours in Claude Code's dark theme, as terminal slots near them.
const TONE: Record<Tone, string> = {
  dbg: '90', inf: '32', wrn: '33', err: '31', crt: '41;30', dim: '90', text: '39',
  handback: '38;5;209', kw: '38;5;12', str: '38;5;13', num: '38;5;209', type: '38;5;14', comment: '90', add: '32', del: '31',
  read: '38;5;14', edit: '38;5;13', bash: '38;5;5', web: '38;5;12',
}
const KIND: Record<Kind, number> = { bg: 5, fg: 4, agent: 13, handback: 209 }
const style: Style = {
  fg: (t, s) => `${ESC}[${TONE[t]}m${s}${ESC}[0m`,
  source: (c, s) => `${ESC}[${shadeOf(c) === 1 ? '1;' : shadeOf(c) === 2 ? '2;' : ''}38;5;${KIND[kindOf(c)]}m${s}${ESC}[0m`,
  bold,
  underline: (s) => `${ESC}[4m${s}${ESC}[24m`,
}

const t0 = new Date(2026, 11, 1, 14, 32, 7, 9).getTime()
const sources: Source[] = [
  { key: 'dev', tag: 'dev', title: 'npm run dev', color: colorOf('bg', 0) },
  { key: 'test', tag: 'test', title: 'npm test', color: colorOf('bg', 1) },
  { key: 'ex', tag: 'Explore', title: 'Explore', color: colorOf('agent', 0) },
  { key: 'build', tag: 'build', title: 'npm run build', color: colorOf('bg', 2) },
]
const by = new Map(sources.map((x) => [x.key, x]))
const e = (ms: number, key: string, text: string, kind: Entry['kind'] = 'line'): Entry => ({ at: t0 + ms, source: key, tag: by.get(key)!.tag, color: by.get(key)!.color, kind, text })
const entries: Entry[] = [
  e(-2004, 'dev', 'INF server listening on http://localhost:5173'),
  e(-1950, 'test', '> vitest run'),
  e(-1100, 'dev', 'DBG hmr update /src/cart.ts'),
  e(-1000, 'ex', 'Read src/auth/token.ts', 'tool'),
  e(-700, 'test', '✓ cart.test.ts (12 tests) 84ms'),
  e(0, 'dev', 'WRN slow request GET /api/orders 1840ms'),
  e(321, 'ex', 'Grep "refresh" src/auth', 'tool'),
  e(893, 'test', '✗ checkout.test.ts > applies coupon'),
  e(894, 'test', 'ERR AssertionError: expected 90 to be 81'),
  e(1111, 'dev', 'CRT database pool exhausted (20/20)'),
  e(1446, 'ex', 'Read src/auth/session.ts', 'tool'),
  e(1901, 'build', 'ERR src/cart.ts(42,7): error TS2322'),
  e(1902, 'build', '── npm run build exited 1 after 6s ──', 'end'),
  e(2291, 'dev', 'INF GET /api/orders 200 212ms'),
  e(2600, 'ex', 'token refresh lives in src/auth/session.ts:41', 'handback'),
  e(2865, 'dev', 'DBG cache hit orders:page=1'),
]
const v: View = { sources, entries }

const WIDE = 120
const chat = [
  `${bold('>')} start the dev server, run the tests and the build in the background, then look at the auth code`,
  '',
  `${style.fg('inf', '●')} ${bold('Bash')}(npm run dev)`,
  `  ${dim('⎿')}  Running in the background (↓ to manage)`,
  `${style.fg('inf', '●')} ${bold('Bash')}(npm test)`,
  `  ${dim('⎿')}  Running in the background (↓ to manage)`,
  `${style.fg('inf', '●')} ${bold('Bash')}(npm run build)`,
  `  ${dim('⎿')}  Running in the background (↓ to manage)`,
  `${style.fg('inf', '●')} ${bold('Explore')}(find auth code)`,
  `  ${dim('⎿')}  Read src/auth/session.ts … +8 tool uses`,
  '',
]
const promptBox = (w: number) => [dim('─'.repeat(w)), `${bold('>')} `, dim('─'.repeat(w)), dim('  ⏵⏵ auto mode on (shift+tab to cycle)     ? for shortcuts')]
const pad = (s: string, w: number) => s + ' '.repeat(Math.max(0, w - cells(s)))
// The engine draws [-] five cells right of the band's body.
const bandRows = (lines: string[], w: number) => lines.map((l, i) => (i === 0 ? `${pad(l, w - 5)}  ${dim('[-]')}` : l))

const scenes: Record<string, Scene> = {
  'stream-following.png': { columns: WIDE, rows: [...chat, ...bandRows(streamLines(v, WIDE - 5, style), WIDE), ...promptBox(WIDE)] },
  'stream-collapsed.png': {
    columns: WIDE,
    rows: [...chat, `${pad(bold('rearview') + dim(' collapsed'), WIDE - 5)}  ${dim('[+]')}`, ...promptBox(WIDE), dim(ticker(v))],
  },
  'stream-empty.png': { columns: 80, rows: [...bandRows(streamLines({ sources: [], entries: [] }, 75, style), 80), ...promptBox(80)] },
  'stream-busy.png': { columns: 80, rows: [...bandRows(streamLines({ sources, entries: entries.slice(0, 7) }, 75, style, { rows: 5 }), 80), ...promptBox(80)] },
  'stream-done.png': { columns: 80, rows: [...bandRows(streamLines(v, 75, style, { rows: 5 }), 80), ...promptBox(80)] },
}

function browser(): string {
  if (process.env.CHROME) return process.env.CHROME
  for (const name of ['google-chrome', 'chromium', 'chromium-browser']) {
    if (spawnSync(name, ['--version']).status === 0) return name
  }
  const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
  if (existsSync(edge)) return edge
  if (existsSync('/usr/bin/firefox')) return '/usr/bin/firefox'
  throw new Error('no Chrome, Chromium, Edge or Firefox: set CHROME')
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))

// A profile of its own per shot (Firefox: -profile), so the browser does not join a running one. Edge on Windows can
// stay open after it saved the shot: wait until the file stops growing, then end it.
async function shoot(exe: string, html: string, shot: string, size: string) {
  rmSync(shot, { force: true })
  const args = /firefox/i.test(exe)
    ? ['--headless', '-no-remote', '-profile', `${html}.profile`, '--window-size', size, '--screenshot', shot, `file://${html}`]
    : [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check', `--user-data-dir=${html}.profile`,
    '--force-device-scale-factor=2', `--window-size=${size}`, `--screenshot=${shot}`, `file:///${html.replace(/\\/g, '/')}`]
  if (args.includes('-profile')) mkdirSync(`${html}.profile`, { recursive: true })
  const child = spawn(exe, args, { stdio: 'ignore' })
  const exited = new Promise((done) => child.on('exit', done))
  let last = -1
  for (const end = Date.now() + 60_000; Date.now() < end; ) {
    await sleep(250)
    const bytes = existsSync(shot) ? statSync(shot).size : -1
    if (bytes > 0 && bytes === last) break
    last = bytes
  }
  child.kill()
  await exited
  if (!existsSync(shot)) throw new Error(`no ${shot}`)
}

mkdirSync(outDir, { recursive: true })
const work = join(process.env.TMPDIR || tmpdir(), `rearview-shots-${process.pid}`)
mkdirSync(work, { recursive: true })
const exe = browser()
for (const [name, scene] of Object.entries(scenes)) {
  const html = join(work, name.replace('.png', '.html'))
  writeFileSync(html, page(scene))
  const size = `${scene.columns * CELL_W + 2 * PAD_X},${heightOf(scene) * CELL_H + 2 * PAD_Y}`
  await shoot(exe, html, join(outDir, name), size)
  console.log(join(outDir, name))
}
rmSync(work, { recursive: true, force: true })
