import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fc from 'fast-check'
import { visibleWidth } from '@earendil-works/pi-tui'
import { cleanLine, parseNotification, parseStart } from '../claude/parse.ts'
import { codeSpans, langOfCommand, langOfLine } from '../claude/syntax.ts'
import { BUFFER, cells, colorOf, kindOf, nextColor, shadeOf, graphemes, highlights, levelOf, markStyle, runs, sourceTag, streamLines, ticker, type Entry, type Style, type View } from '../claude/stream.ts'
import { emptyStream, finishCall, subagentReport, prune, startCall, subagentTools, updateCall, view } from './panel.ts'
import rearview, { readSettings } from './index.ts'

const plain: Style = { fg: (_t, s) => s, source: (_c, s) => s, bold: (s) => s }
const text = (t: string) => ({ content: [{ type: 'text', text: t }] })
// Rows without their time.
const bodies = (lines: string[]) => lines.slice(2).map((l) => l.slice(13))

test('a tool call streams only its new lines, then its end row with the exit code, and leaves the legend after 30 s', () => {
  const s = emptyStream()
  startCall(s, 't1', 'bash', { command: 'npm run dev\n--watch' }, 0)
  // Pi sends the whole output so far each time.
  assert.equal(updateCall(s, 't1', text('a\nINF b\n\x1b[32mc\x1b[0m\n 50%'), 0), true)
  assert.equal(updateCall(s, 't1', text('a\nINF b\n\x1b[32mc\x1b[0m\n 50%\r100%\nd\n'), 1_000), true)
  assert.equal(updateCall(s, 't1', text('a\nINF b\n\x1b[32mc\x1b[0m\n 50%\r100%\nd\n'), 1_000), false)
  assert.equal(finishCall(s, 't1', text('a\nINF b\nc\n 50%\r100%\nd\ne\n\nCommand exited with code 2'), true, 6_400), true)
  assert.deepEqual(bodies(streamLines(view(s), 60, plain, { rows: 10 })), ['dev a', 'dev INF b', 'dev c', 'dev 100%', 'dev d', 'dev e', 'dev ── npm run dev exited 2 after 6s ──'])
  assert.match(streamLines(view(s), 60, plain)[1]!, /^rearview  npm run dev$/)
  assert.equal(prune(s, 36_399), false)
  assert.equal(prune(s, 36_400), true)
  assert.deepEqual(streamLines(view(s), 60, plain), ['╌'.repeat(60), 'rearview', 'No background tasks.'])
})

test('a foreground bash call shows its source, its lines live and its end row', () => {
  const s = emptyStream()
  startCall(s, 'f', 'bash', { command: 'cd web && npm run build' }, 0)
  updateCall(s, 'f', text('compiling\n'), 500)
  finishCall(s, 'f', text('compiling\nERROR boom\n\nCommand exited with code 2'), true, 2_000)
  assert.deepEqual(bodies(streamLines(view(s), 80, plain)), ['build compiling', 'build ERROR boom', 'build ── cd web && npm run build exited 2 after 2s ──'])
})

test('blank lines of a tool call never enter the log', () => {
  const s = emptyStream()
  startCall(s, 'b', 'bash', { command: 'make' }, 0)
  updateCall(s, 'b', text('a\n\n   \n\x1b[0m\nb\n'), 100)
  finishCall(s, 'b', text('a\n\n   \n\x1b[0m\nb\n\n\nc\n\n'), false, 1_000)
  assert.deepEqual(s.entries.filter((e) => e.kind === 'line').map((e) => e.text), ['a', 'b', 'c'])
})

// Pi's bash tool: the output from line 1, cut to its last `max` lines, with details.truncation then.
const window = (all: string[], max: number) => {
  const shown = all.slice(-max)
  const t = all.length > max ? { details: { truncation: { truncated: true, totalLines: all.length, outputLines: shown.length } } } : {}
  return { ...text(shown.join('\n') + '\n'), ...t }
}

test('a long output logs each line once, past 200 lines and past the 2,000-line cut', () => {
  for (const total of [250, 2_600]) {
    const s = emptyStream()
    startCall(s, 'b', 'bash', { command: 'make' }, 0)
    const all = Array.from({ length: total }, (_, i) => `line ${i}`)
    const logged: string[] = []
    // Each read has its own time, so a read's new rows are the ones with that time.
    for (let at = 50; at <= total; at += 50) {
      updateCall(s, 'b', window(all.slice(0, at), 2_000), at)
      logged.push(...s.entries.filter((e) => e.at === at).map((e) => e.text))
    }
    finishCall(s, 'b', { ...window(all, 2_000), content: [{ type: 'text', text: `${all.slice(-2_000).join('\n')}\n\n[Showing lines ${total - 1_999}-${total} of ${total}]` }] }, false, 9_000)
    assert.deepEqual(s.entries.filter((e) => e.at === 9_000).map((e) => e.kind), ['end'])
    assert.deepEqual(logged, all, `total ${total}`)
    assert.deepEqual(bodies(streamLines(view(s), 60, plain, { rows: 2 })), [`make line ${total - 1}`, 'make ── make done after 9s ──'])
  }
})

test('a tool that sent no partial result logs only its end row', () => {
  const s = emptyStream()
  startCall(s, 'r', 'read', { path: 'big.ts' }, 0)
  finishCall(s, 'r', text(Array.from({ length: 500 }, (_, i) => `const x${i} = ${i}`).join('\n')), false, 1_000)
  assert.deepEqual(s.entries.map((e) => e.kind), ['end'])
})

const sub = (rs: { agent: string; task: string; status: string; exitCode?: number | null; tools?: string[] }[]) => ({
  content: [{ type: 'text', text: '(running...)' }],
  details: { mode: 'parallel', isError: false, results: rs.map((r) => ({ agent: r.agent, task: r.task, status: r.status, exitCode: r.exitCode ?? null, messages: [
    { role: 'assistant', content: [{ type: 'text', text: 'Looking around.' }, ...(r.tools ?? []).map((name) => ({ type: 'toolCall', name, arguments: { path: 'src/x.ts' } }))] },
  ] })) },
})

test('a subagent streams its tool calls only, then its end row', () => {
  const s = emptyStream()
  startCall(s, 'c1', 'subagent', {}, 0)
  updateCall(s, 'c1', sub([{ agent: 'scout', task: 'find auth code\nmore', status: 'running', tools: ['read'] }]), 1_000)
  updateCall(s, 'c1', sub([{ agent: 'scout', task: 'find auth code', status: 'running', tools: ['read', 'grep'] }]), 2_000)
  assert.equal(s.tasks.has('c1'), false)
  updateCall(s, 'c1', sub([{ agent: 'scout', task: 'find auth code', status: 'failed', exitCode: 2, tools: ['read', 'grep'] }]), 3_000)
  assert.deepEqual(bodies(streamLines(view(s), 60, plain)), ['scout read src/x.ts', 'scout grep src/x.ts', 'scout ── find auth code exited 2 after 3s ──'])
  assert.deepEqual(subagentTools(undefined), [])
})

test('parallel pending subagents, an aborted one, and a chain that grows', () => {
  const s = emptyStream()
  startCall(s, 'p1', 'subagent', {}, 0)
  updateCall(s, 'p1', sub([{ agent: 'a', task: 'x', status: 'pending' }, { agent: 'b', task: 'y', status: 'aborted' }]), 1_000)
  assert.deepEqual([...s.tasks.values()].map((t) => [t.key, t.status]), [['p1#0', 'running'], ['p1#1', 'killed']])
  startCall(s, 'k1', 'subagent', {}, 0)
  updateCall(s, 'k1', sub([{ agent: 'a', task: 'one', status: 'completed', exitCode: 0 }]), 1_000)
  updateCall(s, 'k1', sub([{ agent: 'a', task: 'one', status: 'completed', exitCode: 0 }, { agent: 'b', task: 'two', status: 'running', tools: ['grep'] }]), 2_000)
  finishCall(s, 'k1', sub([{ agent: 'a', task: 'one', status: 'completed', exitCode: 0 }, { agent: 'b', task: 'two', status: 'completed', exitCode: 0, tools: ['grep'] }]), false, 3_000)
  const rows = bodies(streamLines(view(s), 60, plain, { rows: 10 }))
  assert.deepEqual(rows, ['b ── y killed after 1s ──', 'a handback: Looking around.', 'a ── one done after 1s ──', 'b grep src/x.ts', 'b handback: Looking around.', 'b ── two done after 1s ──'])
})

test('the stream shows the newest rows, keeps BUFFER entries, and colours only the level word', () => {
  const s = emptyStream()
  startCall(s, 't', 'bash', { command: 'npm test' }, 0)
  updateCall(s, 't', text(Array.from({ length: 300 }, (_, i) => `line ${i}`).join('\n') + '\n'), 0)
  assert.equal(s.entries.length, BUFFER)
  assert.deepEqual(bodies(streamLines(view(s), 40, plain, { rows: 2 })), ['test line 298', 'test line 299'])
  assert.equal(streamLines(view(s), 40, plain).length, 12)
  const tag: Style = { fg: (t, x) => `<${t}>${x}</>`, source: (c, x) => `[${c}]${x}`, bold: (x) => x }
  const v: View = { sources: [{ key: 'k', tag: 'dev', title: 'npm run dev', color: 3 }], entries: [{ at: 0, source: 'k', tag: 'dev', color: 3, kind: 'line', text: 'a [warn] b' }] }
  assert.match(streamLines(v, 60, tag)[2]!, /\[3\]dev a \[<wrn>warn<\/>\] b$/)
})

test('the collapsed ticker names the newest line and the errors', () => {
  const e = (t: string, kind: Entry['kind'] = 'line'): Entry => ({ at: 0, source: 'k', tag: 'dev', color: 0, kind, text: t })
  const v: View = { sources: [{ key: 'k', tag: 'dev', title: 'npm run dev', color: 0 }], entries: [e('ERR a'), e('FATAL b'), e('ERROR c'), e('DBG cache hit')] }
  assert.match(ticker(v), /^rearview \d\d:\d\d:\d\d\.\d{3} dev DBG cache hit · 2 ERR 1 CRT$/)
  assert.equal(ticker({ sources: [], entries: [] }), 'rearview: No background tasks.')
})

test('levels as words, source tags of chains', () => {
  assert.equal(levelOf('x level=warning y')?.level, 'wrn')
  assert.equal(levelOf('[CRIT] x')?.level, 'crt')
  assert.equal(levelOf('error: no such file')?.level, 'err')
  assert.equal(levelOf('information'), undefined)
  assert.equal(levelOf('more info here'), undefined)
  assert.equal(levelOf('No error found'), undefined)
  assert.equal(sourceTag('npm run dev'), 'dev')
  assert.equal(sourceTag('yarn build'), 'build')
  assert.equal(sourceTag('cd web && npm run build'), 'build')
  assert.equal(sourceTag('cd a; make || true'), 'make')
  assert.equal(sourceTag('npm run build || exit 1'), 'build')
  assert.equal(sourceTag("sh -c 'x && y'"), 'sh')
})

const WORDS = ['error', 'Error', 'ERR!', 'failed', 'FAIL', '✗', '×', 'AssertionError', 'TS2322', 'warn', 'warning', 'WARN', 'deprecated', '✓', 'PASS', 'passed', 'ready', '84ms', '412 ms', '1.2s', 'http://x.io/a', 'ERROR', '[warn]', 'errorHandler', ' ', '.', 'a', '(', ':']

// For any line built from highlight words and filler, the marks never overlap and the line drawn with
// a plain Style is the line unchanged.
test('highlights never overlap and leave the text unchanged', () => {
  fc.assert(fc.property(fc.array(fc.oneof(fc.constantFrom(...WORDS), fc.string({ maxLength: 4 })), { maxLength: 20 }), (parts) => {
    const line = cleanLine(parts.join(''))
    const hs = highlights(line)
    for (let i = 1; i < hs.length; i++) assert.ok(hs[i - 1]!.index + hs[i - 1]!.length <= hs[i]!.index)
    for (const h of hs) assert.ok(h.length > 0 && h.index + h.length <= line.length)
    const u: Style = { ...plain, underline: (s) => s }
    const v: View = { sources: [{ key: 'k', tag: 'x', title: 'x', color: 0 }], entries: [{ at: 0, source: 'k', tag: 'x', color: 0, kind: 'line', text: line }] }
    const width = cells(line) + 30
    assert.equal(streamLines(v, width, u, { width: cells })[2]!.slice(15), line)
  }))
})

test('a URL is underlined where the host draws underline, plain where it does not', () => {
  const v: View = { sources: [{ key: 'k', tag: 'x', title: 'x', color: 0 }], entries: [{ at: 0, source: 'k', tag: 'x', color: 0, kind: 'line', text: 'at http://localhost:5173/ ready' }] }
  const u: Style = { ...plain, fg: (t, s) => `<${t}>${s}</>`, underline: (s) => `_${s}_` }
  assert.match(streamLines(v, 80, u)[2]!, /x at _http:\/\/localhost:5173\/_ <inf>ready<\/>$/)
  assert.match(streamLines(v, 80, { ...u, underline: undefined })[2]!, /x at http:\/\/localhost:5173\/ <inf>ready<\/>$/)
  assert.deepEqual(runs(markStyle.underline!('u')), [{ text: 'u', underline: true }])
})

test('level words and red, yellow and green highlight words are bold; durations and URLs are not', () => {
  const v: View = { sources: [{ key: 'k', tag: 'x', title: 'x', color: 0 }], entries: [{ at: 0, source: 'k', tag: 'x', color: 0, kind: 'line', text: 'WRN failed warn ✓ 84ms http://a.io' }] }
  const got = runs(streamLines(v, 80, markStyle)[2]!)
  const of = (t: string) => got.find((r) => r.text === t)
  assert.deepEqual(of('failed'), { text: 'failed', tone: 'err', bold: true })
  assert.deepEqual(of('warn'), { text: 'warn', tone: 'wrn', bold: true })
  assert.deepEqual(of('✓'), { text: '✓', tone: 'inf', bold: true })
  assert.deepEqual(of('WRN'), { text: 'WRN', tone: 'wrn', bold: true })
  assert.deepEqual(of('84ms'), { text: '84ms', tone: 'dim' })
  assert.deepEqual(of('http://a.io'), { text: 'http://a.io', underline: true })
})

test('a highlight is taken from the uncut line: a word cut short stays plain', () => {
  const row = (text: string, width: number) => {
    const v: View = { sources: [{ key: 'k', tag: 'x', title: 'x', color: 0 }], entries: [{ at: 0, source: 'k', tag: 'x', color: 0, kind: 'line', text }] }
    return runs(streamLines(v, width, markStyle)[2]!)
  }
  // 6 columns drop the time and the tag and cut the message to `error…`.
  const cutRuns = row('errorHandlerFactory', 6)
  assert.equal(cutRuns.map((r) => r.text).join(''), 'error…')
  assert.equal(cutRuns.some((r) => r.tone === 'err'), false)
  assert.equal(row('error at x', 30).find((r) => r.text === 'error')?.tone, 'err')
  // A 1 MB line reads only its shown part.
  const t0 = Date.now()
  row('error '.repeat(200_000), 80)
  assert.ok(Date.now() - t0 < 500)
})

test('a URL cut at the band edge stays underlined up to the cut', () => {
  const v: View = { sources: [{ key: 'k', tag: 'x', title: 'x', color: 0 }], entries: [{ at: 0, source: 'k', tag: 'x', color: 0, kind: 'line', text: 'http://localhost:5173/very/long/path' }] }
  const got = runs(streamLines(v, 20, markStyle)[2]!)
  assert.deepEqual(got.at(-2), { text: 'http://localhost:', underline: true })
  assert.deepEqual(got.at(-1), { text: '…' })
})

test('a long slashed line finds its highlights fast', () => {
  const line = ('a'.repeat(2000) + ' ' + '/error'.repeat(1000)).slice(0, 3236)
  const t0 = performance.now()
  highlights(line)
  assert.ok(performance.now() - t0 < 50, `${performance.now() - t0} ms`)
})

test('a 3000-column row is cut fast', () => {
  const v: View = { sources: [{ key: 'k', tag: 'x', title: 'x', color: 0 }], entries: [{ at: 0, source: 'k', tag: 'x', color: 0, kind: 'line', text: 'x'.repeat(6000) }] }
  const t0 = performance.now()
  streamLines(v, 3000, plain)
  assert.ok(performance.now() - t0 < 50, `${performance.now() - t0} ms`)
})

test('a cut URL in a slashed path keeps its underline', () => {
  const v: View = { sources: [{ key: 'k', tag: 'x', title: 'x', color: 0 }], entries: [{ at: 0, source: 'k', tag: 'x', color: 0, kind: 'line', text: 'see https://ci.io/runs/42/failed' }] }
  assert.deepEqual(runs(streamLines(v, 80, markStyle)[2]!).at(-1), { text: 'https://ci.io/runs/42/failed', underline: true })
})

const CLUSTERS = ['❤️', '1️⃣', '👨‍👩‍👧', '👩🏽‍💻', '🇮🇹', '🇯🇵', '👍🏿', '中文', '한', 'ｗ', 'é', 'a', ' ', 'error', '✓', '✅']
// Every whole cluster a row may hold: the samples' and the row chrome's (rule, title, tag, time).
const WHOLE = new Set([...CLUSTERS.flatMap(graphemes), ...graphemes('╌rearview x 0123456789:.…')])

// Rows never pass the width pi-tui measures, and a cut never splits a cluster: pi-tui throws on a
// line wider than the terminal.
test('rows with emoji clusters and CJK never pass the width and never split a cluster', () => {
  fc.assert(fc.property(fc.array(fc.constantFrom(...CLUSTERS), { maxLength: 40 }), fc.integer({ min: 1, max: 60 }), (parts, width) => {
    const text = parts.join('')
    const v: View = { sources: [{ key: 'k', tag: 'x', title: 'x', color: 0 }], entries: [{ at: 0, source: 'k', tag: 'x', color: 0, kind: 'line', text }] }
    for (const line of streamLines(v, width, plain, { width: visibleWidth })) {
      assert.ok(visibleWidth(line) <= width, `${JSON.stringify(line)} at ${width}`)
      const body = line.endsWith('…') ? line.slice(0, -1) : line
      for (const g of graphemes(body)) assert.ok(WHOLE.has(g), JSON.stringify(g))
    }
    for (const line of streamLines(v, width, plain)) assert.ok(cells(line) <= width)
  }))
  for (const c of CLUSTERS) assert.equal(cells(c), visibleWidth(c), c)
})

test('a single-code-point emoji takes two cells, so a row of them stays in its width', () => {
  assert.equal(cells('✅'.repeat(10)), 20)
  assert.equal(cells('❤✓⚠➜'), 4)
  const v: View = { sources: [{ key: 'k', tag: 'x', title: 'x', color: 0 }], entries: [{ at: 0, source: 'k', tag: 'x', color: 0, kind: 'line', text: '✅'.repeat(50) }] }
  for (const width of [5, 20, 41]) for (const line of streamLines(v, width, plain)) {
    assert.ok(cells(line) <= width)
    assert.ok(visibleWidth(line) <= width)
  }
})

test('markStyle lines turn back into runs with their tones and sources', () => {
  assert.deepEqual(runs(markStyle.bold('a') + 'b' + markStyle.fg('crt', 'C') + markStyle.source(4, 'dev')), [
    { text: 'a', bold: true }, { text: 'b' }, { text: 'C', tone: 'crt' }, { text: 'dev', source: 4 },
  ])
})

// pi-tui counts a tab as 3 cells and CJK and emoji as 2: every row must fit by its count.
test('streamLines fits any text in the width, as pi-tui and as the default count it', () => {
  const str = fc.oneof(
    fc.string({ unit: 'binary', maxLength: 60 }),
    fc.array(fc.constantFrom('\t', '漢', '字', '😀', '👍🏽', 'é', 'a', ' ', 'ｱ', '\u0301', 'WRN', 'error'), { maxLength: 40 }).map((c) => c.join('')),
  )
  const entry = fc.record({
    at: fc.nat(10_000_000), source: fc.constant('k'), tag: fc.oneof(fc.constant('security-reviewer-for-auth'), str), color: fc.nat(20),
    kind: fc.constantFrom('line' as const, 'tool' as const, 'end' as const), text: str.map(cleanLine),
  })
  const source = fc.record({ key: fc.constant('k'), tag: str, title: str, color: fc.nat(20) })
  const style: Style = { fg: (_t, s) => `\x1b[31m${s}\x1b[0m`, source: (_c, s) => `\x1b[32m${s}\x1b[0m`, bold: (s) => `\x1b[1m${s}\x1b[0m` }
  fc.assert(fc.property(fc.array(source, { maxLength: 4 }), fc.array(entry, { maxLength: 12 }), fc.integer({ min: 1, max: 120 }), (sources, entries, width) => {
    const v = { sources, entries }
    for (const line of streamLines(v, width, style, { width: visibleWidth })) assert.ok(visibleWidth(line) <= width, JSON.stringify(line))
    for (const line of streamLines(v, width, style)) assert.ok(cells(line) <= width, JSON.stringify(line))
  }))
})

function fakePi(settings: unknown) {
  const handlers: Record<string, (e: any, c: any) => Promise<void>> = {}
  const commands: Record<string, { handler: (args: string, c: any) => Promise<void> }> = {}
  const widget: { factory?: any } = {}
  const ctx = { mode: 'tui', ui: { setWidget: (_id: string, f: unknown) => { widget.factory = f } } }
  const pi = { on: (ev: string, h: any) => { handlers[ev] = h }, registerCommand: (n: string, o: any) => { commands[n] = o }, getSettings: () => ({ rearview: settings }) }
  rearview(pi as never)
  const theme = { fg: (_c: string, s: string) => s, bold: (s: string) => s, inverse: (s: string) => s }
  const draw = (width = 40): string[] | undefined => widget.factory?.({ requestRender: () => {} }, theme).render(width)
  return { handlers, commands, widget, ctx, draw }
}

test('/rearview toggles the Pi stream, which shows the idle text and reads its rows setting', async () => {
  const p = fakePi({ rows: 1 })
  try {
    await p.handlers.session_start!({}, p.ctx)
    assert.equal(p.draw(), undefined)
    await p.commands.rearview!.handler('', p.ctx)
    assert.deepEqual(p.draw(), ['╌'.repeat(40), 'rearview', 'No background tasks.'])
    await p.handlers.tool_execution_start!({ toolCallId: 't', toolName: 'bash', args: { command: 'ls' } }, p.ctx)
    await p.handlers.tool_execution_update!({ toolCallId: 't', partialResult: text('a\nb\n') }, p.ctx)
    assert.deepEqual(bodies(p.draw()!), ['ls b'])
    await p.handlers.tool_execution_end!({ toolCallId: 't', result: text('a\nb\n'), isError: false }, p.ctx)
    assert.match(p.draw()!.at(-1)!, /ls ── ls done after 0s ──$/)
    let cleared = false
    p.ctx.ui.setWidget = (_id: string, f: unknown) => { cleared = f === undefined }
    await p.commands.rearview!.handler('', p.ctx)
    assert.equal(cleared, true)
  } finally {
    await p.handlers.session_shutdown!({}, p.ctx)
  }
})

test('Pi settings fall back to their defaults', () => {
  assert.deepEqual(readSettings(undefined), { rows: 10 })
  assert.deepEqual(readSettings({ rows: 500 }), { rows: 50 })
  assert.deepEqual(readSettings({ rows: 'x' }), { rows: 10 })
})

// The shell's output is arbitrary bytes: a cleaned line never holds a control character.
test('cleanLine leaves no escape, carriage return or newline', () => {
  fc.assert(fc.property(fc.string({ unit: 'binary', maxLength: 200 }), (raw) => {
    assert.doesNotMatch(cleanLine(raw), /[\x00-\x08\x0a-\x1f\x7f]/)
  }))
})
test('parseStart finds any ID and path between other words', () => {
  const id = fc.stringMatching(/^[a-z0-9]{4,12}$/)
  const dir = fc.stringMatching(/^\/[a-z0-9/_ -]{0,30}$/)
  const words = fc.stringMatching(/^[a-zA-Z ,]{0,30}$/)
  fc.assert(fc.property(id, dir, words, words, (tid, d, before, after) => {
    const path = `${d}/${tid}.output`
    const text = `${before} Command running in background with ID: ${tid}. Output is being written to: ${path} ${after}`
    assert.deepEqual(parseStart(text), { id: tid, path: path.trim() })
  }))
})
test('parsers never throw on random text', () => {
  fc.assert(fc.property(fc.string({ unit: 'binary', maxLength: 300 }), (text) => {
    parseStart(text)
    for (const n of parseNotification(text)) assert.ok(['done', 'failed', 'killed'].includes(n.status))
  }))
})
test('parseNotification reads every notification in a message', () => {
  const note = fc.record({ id: fc.stringMatching(/^[a-z0-9]{3,10}$/), status: fc.constantFrom('completed', 'failed', 'killed') })
  fc.assert(fc.property(fc.array(note, { maxLength: 4 }), (notes) => {
    const text = notes.map((n) => `<task-notification>\n<task-id>${n.id}</task-id>\n<status>${n.status}</status>\n</task-notification>`).join('\nsome text\n')
    assert.deepEqual(parseNotification(text).map((n) => n.id), notes.map((n) => n.id))
  }))
})

// A row past its dim time.
const untimed = (row: string) => row.replace(/^<dim>[^<]*<\/> /, '')
const SRC = [{ key: 'k', tag: 'x', title: 'x', color: 0 }]
const tones = (line: string, lang: Parameters<typeof codeSpans>[1]) => codeSpans(line, lang).map((c) => [line.slice(c.index, c.index + c.length), c.tone])

test('a tool call is fg, a subagent agent; tasks of one kind cycle plain, bold, dim', () => {
  const s = emptyStream()
  for (const id of ['a', 'b', 'c', 'd']) startCall(s, id, 'bash', { command: `echo ${id}` }, 0)
  assert.deepEqual([...s.tasks.values()].map((t) => [kindOf(t.color), shadeOf(t.color)]), [['fg', 0], ['fg', 1], ['fg', 2], ['fg', 0]])
  startCall(s, 'c1', 'subagent', {}, 0)
  updateCall(s, 'c1', sub([{ agent: 'scout', task: 'x', status: 'running' }]), 0)
  assert.equal(kindOf(s.tasks.get('c1#0')!.color), 'agent')
  // A freed shade is taken first.
  assert.equal(nextColor([{ color: colorOf('bg', 0) }, { color: colorOf('bg', 2) }], 'bg'), colorOf('bg', 1))
})

test('a tool name takes its tone and bold; no arrow', () => {
  const tag: Style = { fg: (t, x) => `<${t}>${x}</>`, source: (_c, x) => x, bold: (x) => `*${x}*` }
  const row = (text: string) => untimed(streamLines({ sources: SRC, entries: [{ at: 0, source: 'k', tag: 'x', color: 0, kind: 'tool', text }] }, 80, tag)[2]!)
  assert.equal(row('read src/a.ts'), 'x *<read>read</>* src/a.ts')
  assert.equal(row('Edit src/a.ts'), 'x *<edit>Edit</>* src/a.ts')
  assert.equal(row('Bash npm test'), 'x *<bash>Bash</>* npm test')
  assert.equal(row('WebFetch https://x.dev'), 'x *<web>WebFetch</>* https://x.dev')
  assert.equal(row('custom arg'), 'x *custom* arg')
})

test("a subagent's final report gets a handback row before its end row", () => {
  const s = emptyStream()
  startCall(s, 'h1', 'subagent', {}, 0)
  const done = { details: { results: [{ agent: 'scout', task: 'find', status: 'completed', exitCode: 0, messages: [
    { role: 'assistant', content: [{ type: 'toolCall', name: 'read', arguments: { path: 'a.ts' } }] },
    { role: 'assistant', content: [{ type: 'text', text: '\nAuth lives in src/auth.ts.\nDetails.' }] },
  ] }] } }
  finishCall(s, 'h1', done, false, 1_000)
  const tag: Style = { fg: (t, x) => `<${t}>${x}</>`, source: (_c, x) => x, bold: (x) => `*${x}*` }
  assert.deepEqual(streamLines(view(s), 80, tag).slice(3, 4).map(untimed), ['scout *<handback>handback:</>* Auth lives in src/auth.ts.'])
  assert.equal(subagentReport([]), '')
})

test('a bash cat of a file colours its lines as that language', () => {
  const s = emptyStream()
  startCall(s, 'c', 'bash', { command: 'cat src/a.py' }, 0)
  updateCall(s, 'c', text('def f(): # note\n'), 50)
  finishCall(s, 'c', text('def f(): # note\n'), false, 100)
  const tag: Style = { fg: (t, x) => `<${t}>${x}</>`, source: (_c, x) => x, bold: (x) => `*${x}*` }
  assert.equal(untimed(streamLines(view(s), 80, tag)[2]!), 'cat *<kw>def</>* f(): <comment># note</>')
})

test('syntax: languages, detection and diff lines', () => {
  assert.equal(langOfCommand('cat -n src/a.ts'), 'ts')
  assert.equal(langOfCommand('head -n 20 main.go'), 'go')
  assert.equal(langOfCommand('git diff HEAD~1'), 'diff')
  assert.equal(langOfCommand('ls src'), undefined)
  assert.equal(langOfLine('  File "app.py", line 3, in main'), 'py')
  assert.equal(langOfLine('   at Shop.Cart.Add(Item i) in /src/Cart.cs:line 42'), 'cs')
  assert.equal(langOfLine('goroutine 1 [running]:'), 'go')
  assert.equal(langOfLine('{"a": 1}'), 'json')
  assert.equal(langOfLine('SELECT id FROM users'), 'sql')
  assert.equal(langOfLine('INF listening'), undefined)
  assert.deepEqual(tones('const s: Cart = "x" // why', 'ts'), [['const', 'kw'], ['Cart', 'type'], ['"x"', 'str'], ['// why', 'comment']])
  assert.deepEqual(tones('x = 1 # c', 'sql'), [['1', 'num']])
  assert.deepEqual(tones('+let a = 1', 'diff'), [['+', 'add'], ['let', 'kw'], ['1', 'num']])
  assert.deepEqual(tones('-old', 'diff'), [['-', 'del']])
  assert.deepEqual(tones('--- a/x', 'diff'), [])
  assert.deepEqual(tones('{"n": 12, "t": true}', 'json'), [['"n"', 'str'], ['12', 'num'], ['"t"', 'str']])
})

test('a highlight word wins over a syntax span', () => {
  const tag: Style = { fg: (t, x) => `<${t}>${x}</>`, source: (_c, x) => x, bold: (x) => x }
  const v: View = { sources: SRC, entries: [{ at: 0, source: 'k', tag: 'x', color: 0, kind: 'line', text: '"an error here"', lang: 'ts' }] }
  assert.equal(untimed(streamLines(v, 80, tag)[2]!), 'x <str>"an </><err>error</><str> here"</>')
})

test('syntax spans never break the cut', () => {
  fc.assert(fc.property(fc.string({ maxLength: 120 }), fc.integer({ min: 16, max: 60 }), fc.constantFrom('ts', 'py', 'json', 'diff', 'sql' as const), (line, width, lang) => {
    const v: View = { sources: SRC, entries: [{ at: 0, source: 'k', tag: 'x', color: 0, kind: 'line', text: cleanLine(line) || 'x', lang }] }
    for (const row of streamLines(v, width, markStyle)) assert.ok(visibleWidth(row) <= width)
  }))
})

test('a long code line is coloured fast', () => {
  const line = 'const x = "a\\"b" + 0x1F // '.repeat(400).slice(0, 6000)
  const v: View = { sources: SRC, entries: [{ at: 0, source: 'k', tag: 'x', color: 0, kind: 'line', text: line, lang: 'ts' }] }
  const t0 = performance.now()
  streamLines(v, 3000, plain)
  codeSpans('"'.repeat(6000), 'ts')
  assert.ok(performance.now() - t0 < 50, `${performance.now() - t0} ms`)
})

test('JSON and SQL detection skip log prefixes and lone keywords; a pipe reads its first command', () => {
  for (const l of ['[1/4] Resolving packages...', '[0] npm run dev exited', '[2024-05-01 12:00:03] boot', '[==========] 3 tests ran.', 'DELETE /api/cart/42 204', 'UPDATE available: 1.2.3', 'WITH 3 warnings'])
    assert.equal(langOfLine(l), undefined, l)
  assert.equal(langOfLine('{"level":30,"msg":"up"}'), 'json')
  assert.equal(langOfLine('SELECT id FROM t'), 'sql')
  assert.equal(langOfCommand('cat a.ts | less'), 'ts')
  assert.equal(langOfCommand('cat a.ts b.py'), 'ts')
})

test('a long run of newlines before the exit line is read fast', () => {
  const s = emptyStream()
  startCall(s, 'n', 'bash', { command: 'make' }, 0)
  updateCall(s, 'n', text('a\n'), 0)
  const t0 = performance.now()
  finishCall(s, 'n', text('\n'.repeat(50_000) + 'x'), true, 10)
  finishCall(s, 'm', text('\n'.repeat(50_000) + 'x'), true, 10)
  const ms = performance.now() - t0
  assert.ok(ms < 50, `${ms} ms`)
  startCall(s, 'e', 'bash', { command: 'make' }, 0)
  updateCall(s, 'e', text(''), 0)
  finishCall(s, 'e', text('ok\n\n[Showing lines 1-1]\n\nCommand exited with code 3'), true, 10)
  assert.equal(s.tasks.get('e')!.exit, 3)
})

test('the C# frame test is fast on repeated frame fragments', () => {
  const line = '  at A(' + ' at .() in '.repeat(5_000)
  const t0 = performance.now()
  langOfLine(line)
  const ms = performance.now() - t0
  assert.ok(ms < 50, `${ms} ms`)
})
