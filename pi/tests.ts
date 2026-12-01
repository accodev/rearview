import { test } from 'node:test'
import assert from 'node:assert/strict'
import fc from 'fast-check'
import { appendTail, cleanLine, emptyTail, parseNotification, parseStart, tailRows } from '../claude/parse.ts'
import { endCall, lastLines, prune, resultText, startCall, subagentLines, updateCall, type Tasks } from './panel.ts'
import { visibleWidth } from '@earendil-works/pi-tui'
import rearview, { readSettings } from './index.ts'
import { cells, markStyle, paneLines, runs, type Style as PaneStyle } from '../claude/pane.ts'

const plain: PaneStyle = { fg: (_t, s) => s, badge: (_t, s) => s, bold: (s) => s }
const max = { bashLines: 2, agentLines: 5 }

test('a running call shows its header and its last lines, then lingers 30 s', () => {
  const tasks: Tasks = new Map()
  startCall(tasks, 't1', 'bash', { command: 'npm test\n--watch' }, 0)
  const partial = { content: [{ type: 'text', text: 'a\nb\n\x1b[32mc\x1b[0m\n 50%\r100%\n' }] }
  assert.equal(updateCall(tasks, 't1', partial, max, 0), true)
  assert.equal(updateCall(tasks, 't1', partial, max, 0), false)
  assert.deepEqual(tasks.get('t1')!.lines, ['c', '100%'])
  assert.equal(tasks.get('t1')!.title, 'npm test')
  assert.equal(updateCall(tasks, 'other', partial, max, 0), false)
  assert.equal(endCall(tasks, 't1', true, 5_000), true)
  assert.equal(tasks.get('t1')!.status, 'failed')
  assert.equal(prune(tasks, 34_999), false)
  assert.equal(prune(tasks, 35_000), true)
  assert.equal(tasks.size, 0)
})

const sub = (status: string) => ({
  content: [{ type: 'text', text: '(running...)' }],
  details: { mode: 'single', isError: false, results: [{ agent: 'scout', task: 'find auth code\nmore', status, exitCode: status === 'completed' ? 0 : null, messages: [
    { role: 'assistant', content: [{ type: 'text', text: 'Looking around.' }, { type: 'toolCall', name: 'read', arguments: { path: 'src/x.ts' } }] },
    { role: 'toolResult', content: [{ type: 'text', text: 'file body' }] },
    { role: 'assistant', content: [{ type: 'toolCall', name: 'grep', arguments: { pattern: '"refresh"' } }] },
  ] }] },
})

test('a subagent tool call shows each subagent with its tool calls only', () => {
  const tasks: Tasks = new Map()
  startCall(tasks, 'c1', 'subagent', { agent: 'scout', task: 'find auth code' }, 0)
  assert.equal(updateCall(tasks, 'c1', sub('running'), max, 1_000), true)
  assert.equal(tasks.has('c1'), false)
  const t = tasks.get('c1#0')!
  assert.deepEqual([t.kind, t.title, t.status, t.startedAt, t.lines], ['scout', 'find auth code', 'running', 0, ['read src/x.ts', 'grep "refresh"']])
  assert.equal(updateCall(tasks, 'c1', sub('running'), max, 2_000), false)
  updateCall(tasks, 'c1', sub('completed'), max, 3_000)
  assert.deepEqual([tasks.get('c1#0')!.status, tasks.get('c1#0')!.exit, tasks.get('c1#0')!.endedAt], ['done', 0, 3_000])
  assert.deepEqual(subagentLines(undefined, 5), [])
})

test('both layouts stack every task header over its tail', () => {
  const tasks: Tasks = new Map()
  startCall(tasks, 't1', 'bash', { command: 'npm test' }, 0)
  updateCall(tasks, 't1', { content: [{ type: 'text', text: 'one\ntwo' }] }, max, 0)
  startCall(tasks, 'c1', 'subagent', {}, 0)
  updateCall(tasks, 'c1', sub('running'), max, 0)
  const list = [...tasks.values()]
  assert.deepEqual(paneLines(list, 40, 'rail', plain, { now: 65_000 }), [
    'Rearview                       2 running',
    '─'.repeat(40),
    '',
    '▎ npm test                  bash · 1m 5s',
    '▎ one',
    '▎ two',
    '',
    '▎ find auth code           scout · 1m 5s',
    '▎ read src/x.ts',
    '▎ grep "refresh"',
  ])
  const cards = paneLines(list, 40, 'cards', plain, { now: 65_000, heading: false })
  assert.equal(cards[0], `╭${'─'.repeat(38)}╮`)
  assert.equal(cards[1], '│  BASH  npm test                1m 5s │')
  assert.equal(cards[2], `│ one${' '.repeat(33)} │`)
  assert.equal(cards[6], '│  SCOUT  find auth code         1m 5s │')
  assert.equal(cards.length, 10)
})

test('a finished task shows its exit code or its status, and a lower tail setting', () => {
  const done = { kind: 'bash', title: 'b1', status: 'killed' as const, startedAt: 0, endedAt: 1_000, lines: ['1', '2', '3'] }
  const lines = paneLines([done], 40, 'rail', plain, { now: 4_000, heading: false, bashLines: 2 })
  assert.deepEqual(lines, ['▎ b1              bash · killed · 3s ago', '▎ 2', '▎ 3'])
})

test('a tail shorter than its cap shows every line', () => {
  const t = { kind: 'scout', title: 'a', status: 'running' as const, startedAt: 0, lines: ['1', '2'] }
  assert.deepEqual(paneLines([t], 30, 'rail', plain, { now: 0, heading: false, agentLines: 3 }).slice(1), ['▎ 1', '▎ 2'])
})

test('markStyle lines turn back into runs with their tones', () => {
  assert.deepEqual(runs(markStyle.bold(markStyle.fg('dim', 'a')) + 'b' + markStyle.badge('fail', 'C')), [
    { text: 'a', tone: 'dim', bold: true }, { text: 'b' }, { text: 'C', tone: 'fail', bold: true, inverse: true },
  ])
})

test('a result with no text content gives no lines', () => {
  assert.equal(resultText(null), '')
  assert.equal(resultText({ content: [{ type: 'image', data: '' }] }), '')
  assert.deepEqual(lastLines('', 10), [])
})

// The shell's output is arbitrary bytes: a cleaned line never holds a control character.
test('cleanLine leaves no escape, carriage return or newline', () => {
  fc.assert(fc.property(fc.string({ unit: 'binary', maxLength: 200 }), (raw) => {
    assert.doesNotMatch(cleanLine(raw), /[\x00-\x08\x0a-\x1f\x7f]/)
  }))
})

// However the output is cut into reads, the tail is the same.
test('appendTail gives the same lines for any split of the output', () => {
  const text = fc.array(fc.constantFrom('a', 'b', '\n', '\r', ' '), { maxLength: 80 }).map((c) => c.join(''))
  fc.assert(fc.property(text, fc.array(fc.nat(80), { maxLength: 6 }), fc.integer({ min: 1, max: 6 }), (out, cuts, max) => {
    const at = [...new Set(cuts.map((c) => Math.min(c, out.length)))].sort((a, b) => a - b)
    let tail = emptyTail()
    let from = 0
    for (const c of [...at, out.length]) {
      tail = appendTail(tail, out.slice(from, c), max)
      from = c
    }
    assert.deepEqual(tailRows(tail, max), tailRows(appendTail(emptyTail(), out, max), max))
    assert.ok(tail.lines.length <= max)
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

test('paneLines fits every line in the width, in both designs', () => {
  const style: PaneStyle = { fg: (_t, s) => `\x1b[31m${s}\x1b[39m`, badge: (_t, s) => `\x1b[7m${s}\x1b[0m`, bold: (s) => s }
  const task = fc.record({
    kind: fc.constantFrom('bash', 'Explore'),
    title: fc.string({ maxLength: 80 }).map(cleanLine),
    status: fc.constantFrom('running' as const, 'failed' as const, 'killed' as const, 'done' as const),
    exit: fc.nat(255),
    startedAt: fc.nat(10_000_000),
    endedAt: fc.nat(10_000_000),
    lines: fc.array(fc.string({ maxLength: 120 }).map(cleanLine), { maxLength: 14 }),
  })
  fc.assert(fc.property(fc.array(task, { maxLength: 4 }), fc.integer({ min: 30, max: 160 }), fc.constantFrom('cards' as const, 'rail' as const), (tasks, width, variant) => {
    for (const line of paneLines(tasks, width, variant, style, { now: 10_000_000 })) assert.ok(cells(line) <= width, line)
  }))
})

const result = (rs: { agent: string; task: string; status: string; exitCode?: number | null; tools?: string[] }[]) => ({
  content: [{ type: 'text', text: '' }],
  details: { mode: 'parallel', isError: false, results: rs.map((r) => ({ agent: r.agent, task: r.task, status: r.status, exitCode: r.exitCode ?? null, messages: [
    { role: 'assistant', content: (r.tools ?? []).map((name) => ({ type: 'toolCall', name, arguments: { path: 'a' } })) },
  ] })) },
})

test('a failed or aborted subagent shows its status word, a non-zero exit code over it', () => {
  const tasks: Tasks = new Map()
  startCall(tasks, 'c1', 'subagent', {}, 0)
  updateCall(tasks, 'c1', result([
    { agent: 'a', task: 'x', status: 'failed', exitCode: 0 },
    { agent: 'b', task: 'y', status: 'aborted' },
    { agent: 'c', task: 'z', status: 'failed', exitCode: 3 },
  ]), max, 1_000)
  const heads = paneLines([...tasks.values()], 40, 'rail', plain, { now: 2_000, heading: false }).filter((l) => / · /.test(l))
  assert.match(heads[0]!, /a · failed · 1s ago$/)
  assert.match(heads[1]!, /b · killed · 1s ago$/)
  assert.match(heads[2]!, /c · exit 3 · 1s ago$/)
})

test('parallel pending subagents run, and a chain grows one task per step', () => {
  const tasks: Tasks = new Map()
  startCall(tasks, 'p1', 'subagent', {}, 0)
  updateCall(tasks, 'p1', result([{ agent: 'a', task: 'x', status: 'pending' }, { agent: 'b', task: 'y', status: 'running', tools: ['read'] }]), max, 0)
  assert.deepEqual([...tasks.values()].map((t) => [t.key, t.status, t.lines]), [['p1#0', 'running', []], ['p1#1', 'running', ['read a']]])
  startCall(tasks, 'k1', 'subagent', {}, 0)
  updateCall(tasks, 'k1', result([{ agent: 'a', task: 'one', status: 'completed', exitCode: 0 }]), max, 1_000)
  assert.equal(updateCall(tasks, 'k1', result([{ agent: 'a', task: 'one', status: 'completed', exitCode: 0 }, { agent: 'b', task: 'two', status: 'running', tools: ['grep'] }]), max, 2_000), true)
  assert.deepEqual([tasks.get('k1#0')!.status, tasks.get('k1#0')!.endedAt, tasks.get('k1#1')!.status], ['done', 1_000, 'running'])
  endCall(tasks, 'k1', false, 3_000)
  assert.equal(tasks.get('k1#1')!.status, 'done')
  assert.equal(tasks.get('k1#0')!.endedAt, 1_000)
})

test('the pane caps its tasks and rows with a "+N more" row', () => {
  const many = Array.from({ length: 14 }, (_, i) => ({ kind: 'bash', title: `t${i}`, status: 'running' as const, startedAt: 0, lines: ['1', '2'] }))
  for (const variant of ['cards', 'rail'] as const) {
    const lines = paneLines(many, 40, variant, plain, { now: 0, maxLines: 40 })
    assert.ok(lines.length <= 40, `${variant} ${lines.length}`)
    assert.match(lines.at(-1)!, /^\+\d+ more$/)
    assert.equal(paneLines(many, 40, variant, plain, { now: 0, maxLines: 1000 }).at(-1), '+4 more')
  }
})

// pi-tui counts a tab as 3 cells and CJK and emoji as 2: every row must fit by its count.
test('paneLines fits any text in the width, as pi-tui and as the default count it', () => {
  const text = fc.oneof(
    fc.string({ unit: 'binary', maxLength: 60 }),
    fc.array(fc.constantFrom('\t', '漢', '字', '😀', '👍🏽', 'é', 'a', ' ', 'ｱ', '́'), { maxLength: 40 }).map((c) => c.join('')),
  )
  const task = fc.record({
    kind: fc.oneof(fc.constant('bash'), fc.constant('security-reviewer-for-auth'), text),
    title: text,
    status: fc.constantFrom('running' as const, 'failed' as const, 'killed' as const, 'done' as const),
    exit: fc.nat(255),
    startedAt: fc.nat(10_000_000),
    endedAt: fc.nat(10_000_000),
    lines: fc.array(text.map(cleanLine), { maxLength: 6 }),
  })
  const style: PaneStyle = { fg: (_t, s) => `\x1b[31m${s}\x1b[39m`, badge: (_t, s) => `\x1b[7m${s}\x1b[0m`, bold: (s) => s }
  fc.assert(fc.property(fc.array(task, { maxLength: 3 }), fc.oneof(fc.integer({ min: 1, max: 3 }), fc.integer({ min: 4, max: 120 })), fc.constantFrom('cards' as const, 'rail' as const), (tasks, width, variant) => {
    for (const line of paneLines(tasks, width, variant, style, { now: 10_000_000, width: visibleWidth })) assert.ok(visibleWidth(line) <= width, JSON.stringify(line))
    for (const line of paneLines(tasks, width, variant, style, { now: 10_000_000 })) assert.ok(cells(line) <= width, JSON.stringify(line))
  }))
})

test('a long agent kind is cut in its badge at width 30', () => {
  const t = { kind: 'security-reviewer-for-auth', title: 'check login', status: 'running' as const, startedAt: 0, lines: [] }
  const lines = paneLines([t], 30, 'cards', plain, { now: 0, heading: false })
  assert.ok(lines.every((l) => cells(l) <= 30))
  assert.match(lines[1]!, /SECURITY-REVIE?.*… /)
})

function fakePi(settings: unknown) {
  const handlers: Record<string, (e: any, c: any) => Promise<void>> = {}
  const commands: Record<string, { handler: (args: string, c: any) => Promise<void> }> = {}
  const widget: { factory?: any } = {}
  let renders = 0
  const ctx = { mode: 'tui', ui: { setWidget: (_id: string, f: unknown) => { widget.factory = f } } }
  const pi = { on: (ev: string, h: any) => { handlers[ev] = h }, registerCommand: (n: string, o: any) => { commands[n] = o }, getSettings: () => ({ rearview: settings }) }
  rearview(pi as never)
  const theme = { fg: (_c: string, s: string) => s, bold: (s: string) => s, inverse: (s: string) => s }
  const draw = (width = 40): string[] | undefined => widget.factory?.({ requestRender: () => renders++ }, theme).render(width)
  return { handlers, commands, widget, ctx, draw }
}

test('/rearview toggles the Pi pane, which shows the idle text and reads its settings', async () => {
  const p = fakePi({ layout: 'rail', bashLines: 1 })
  try {
  await p.handlers.session_start!({}, p.ctx)
  assert.equal(p.draw(), undefined)
  await p.commands.rearview!.handler('', p.ctx)
  assert.deepEqual(p.draw(), ['Rearview' + ' '.repeat(32), '─'.repeat(40), 'No background tasks.'])
  await p.handlers.tool_execution_start!({ toolCallId: 't', toolName: 'bash', args: { command: 'ls' } }, p.ctx)
  await p.handlers.tool_execution_update!({ toolCallId: 't', partialResult: { content: [{ type: 'text', text: 'a\nb' }] } }, p.ctx)
  const lines = p.draw()!
  assert.equal(lines[1], '─'.repeat(40))
  assert.deepEqual(lines.slice(3), ['▎ ls' + ' '.repeat(27) + 'bash · 0s', '▎ b'])
  await p.handlers.tool_execution_end!({ toolCallId: 't', result: { content: [] }, isError: false }, p.ctx)
  p.widget.factory = undefined
  let cleared = false
  p.ctx.ui.setWidget = (_id: string, f: unknown) => { cleared = f === undefined }
  await p.commands.rearview!.handler('', p.ctx)
  assert.equal(cleared, true)
  } finally {
    await p.handlers.session_shutdown!({}, p.ctx)
  }
})

test('Pi settings fall back to their defaults', () => {
  assert.deepEqual(readSettings(undefined), { layout: 'cards', bashLines: 10, agentLines: 5 })
  assert.deepEqual(readSettings({ layout: 'rail', bashLines: 500, agentLines: 'x' }), { layout: 'rail', bashLines: 100, agentLines: 5 })
})

test('the cap keeps running tasks first, then the newest, drawn in start order', () => {
  const reads = Array.from({ length: 12 }, (_, i) => ({ kind: 'read', title: `r${i}`, status: 'done' as const, startedAt: i, endedAt: 100, lines: [] }))
  const run = { kind: 'bash', title: 'npm test', status: 'running' as const, startedAt: 0, lines: ['x'] }
  for (const variant of ['cards', 'rail'] as const) {
    const lines = paneLines([run, ...reads], 40, variant, plain, { now: 100, heading: false, maxLines: 1000 })
    const titles = lines.map((l) => /(npm test|r\d+)/.exec(l)?.[1]).filter(Boolean)
    assert.deepEqual(titles, ['npm test', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8', 'r9', 'r10', 'r11'])
    assert.equal(lines.at(-1), '+3 more')
  }
})

test('a first task taller than the cap has its tail cut to the rows left', () => {
  const big = { kind: 'bash', title: 'b', status: 'running' as const, startedAt: 0, lines: Array.from({ length: 100 }, (_, i) => `${i}`) }
  const other = { ...big, title: 'c', startedAt: -1 }
  for (const variant of ['cards', 'rail'] as const) {
    const lines = paneLines([other, big], 40, variant, plain, { now: 0, bashLines: 100 })
    assert.equal(lines.length, 40, variant)
    assert.equal(lines.at(-1), '+1 more')
    assert.ok(lines.some((l) => l.includes('99')))
  }
})
