// Renders the pane designs into PNGs under the given directory, with the screenshot trick of
// accodev/pullywog: claude/pane.ts draws terminal lines on fixed made-up tasks, this script lays them
// into scenes, turns them into an HTML page of monospace cells, and a headless browser takes the picture.
//
//   node --experimental-strip-types --no-warnings scripts/screenshots.ts <out-dir>
//
// CHROME names a Chromium browser; otherwise google-chrome, chromium, Edge on Windows, or Firefox.

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { cells, paneLines, type Style, type Task, type Tone, type Variant } from '../claude/pane.ts'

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
  let html = ''
  for (const part of bare.split(/(\x1b\[[0-9;]*m)/)) {
    const sgr = /^\x1b\[([0-9;]*)m$/.exec(part)
    if (!sgr) {
      if (!part) continue
      const style = [fg && `color:${fg}`, bg && `background:${bg}`, bold && 'font-weight:700'].filter(Boolean).join(';')
      html += style ? `<span style="${style}">${escape(part)}</span>` : escape(part)
      continue
    }
    const codes = (sgr[1] || '0').split(';').map(Number)
    for (let i = 0; i < codes.length; i++) {
      const c = codes[i]!
      if (c === 0) [fg, bg, bold] = [null, null, false]
      else if (c === 1) bold = true
      else if (c === 22) bold = false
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
const rgb = (r: number, g: number, b: number) => `2;${r};${g};${b}`
// The hosts' colours: yellow (slot 3) for a running shell, blue (slot 4) for an agent.
const TONE: Record<Tone, string> = {
  run: '5;3', agent: '5;4', fail: '5;1', done: '5;2', text: '5;7', dim: '5;8',
}
const style: Style = {
  fg: (t, s) => `${ESC}[38;${TONE[t]}m${s}${ESC}[39m`,
  badge: (t, s) => `${ESC}[48;${TONE[t]}m${ESC}[38;2;20;27;30m${ESC}[1m${s}${ESC}[0m`,
  bold,
}

const now = Date.now()
const tasks: Task[] = [
  { kind: 'bash', title: 'npm test', status: 'running', startedAt: now - 72_000, lines: [
    ' RUN  v3.2.4 /home/dev/shop', '', ' ✓ src/cart.test.ts (12 tests) 38ms', ' ✓ src/tax.test.ts (8 tests) 21ms',
    ' ✓ src/auth/login.test.ts (6 tests) 54ms', ' ✓ src/auth/session.test.ts (9 tests) 77ms', ' ❯ src/printer.test.ts (4 tests)',
    '', ' Test Files  4 passed (5)', '      Tests  35 passed (39)',
  ] },
  { kind: 'Explore', title: 'find auth code', status: 'running', startedAt: now - 40_000, lines: [
    'Read src/auth/login.ts', 'Read src/auth/token.ts', 'Grep "refresh" src/auth', 'Read src/auth/session.ts', 'Grep "expiresAt" src',
  ] },
  { kind: 'bash', title: 'npm run build', status: 'failed', exit: 1, startedAt: now - 20_000, endedAt: now - 3_000, lines: [
    '> shop@1.4.0 build', '> tsc -p .', "src/tail.ts(42,7): error TS2322: Type 'string' is not assignable to type 'number'.",
  ] },
  { kind: 'bash', title: 'npm test', status: 'done', exit: 0, startedAt: now - 90_000, endedAt: now - 12_000, lines: [
    ' Test Files  5 passed (5)', '      Tests  39 passed (39)',
  ] },
]
const pane = (variant: Variant, width: number, list = tasks, tail?: number) => paneLines(list, width, variant, style, { now, tail })

const WIDE = 150
const PANE = 46
const CHAT = WIDE - PANE - 3
const chat = [
  `${bold('❯')} run the tests in the background and find where the auth code lives`,
  '',
  `${dim('●')} Starting the test run in the background.`,
  '',
  `${style.fg('done', '●')} ${bold('Bash')}(npm test)`,
  `  ${dim('⎿')}  Running in the background`,
  '',
  `${style.fg('done', '●')} ${bold('Task')}(find auth code)`,
  `  ${dim('⎿')}  Explore agent started`,
  '',
  `${dim('●')} The tests run in the background. An Explore agent`,
  '  searches src/ for the login and session code.',
  '',
]
const promptBox = (w: number) => [dim(`╭${'─'.repeat(w - 2)}╮`), `${dim('│')} ${bold('❯')} ${' '.repeat(w - 5)}${dim('│')}`, dim(`╰${'─'.repeat(w - 2)}╯`), dim('  ? for shortcuts')]
const pad = (s: string, w: number) => s + ' '.repeat(Math.max(0, w - cells(s)))

function wide(variant: Variant): Scene {
  const right = pane(variant, PANE, tasks.slice(0, 3))
  const left = [...chat, ...promptBox(CHAT)]
  const height = Math.max(left.length, right.length) + 1
  const rows = Array.from({ length: height }, (_, i) => `${pad(left[i] ?? '', CHAT)} ${dim('│')} ${right[i] ?? ''}`)
  return { columns: WIDE, rows }
}

const NARROW = 90
const narrow = (variant: Variant): Scene => ({
  columns: NARROW,
  rows: [...chat.slice(0, 9), '', ...pane(variant, NARROW, tasks.slice(0, 3), 2), '', ...promptBox(NARROW)],
})
const ended = (variant: Variant): Scene => ({ columns: PANE, rows: pane(variant, PANE, [tasks[0]!, tasks[2]!, tasks[3]!]) })

const scenes: Record<string, Scene> = {}
for (const v of ['cards', 'rail'] as const) {
  scenes[`${v}-wide.png`] = wide(v)
  scenes[`${v}-ended.png`] = ended(v)
  scenes[`${v}-narrow.png`] = narrow(v)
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
