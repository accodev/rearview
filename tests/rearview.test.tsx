import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

const BAND = {
  plugin: 'rearview',
  component: 'AbovePrompt',
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 20, bodyColumns: 70, scroll: { offset: 0, bodyRows: 20 }, view: {} } as {
    hasSurvey: boolean
    isCollapsed: boolean
    isWorking: boolean
    maxRows: number
    bodyColumns: number
    scroll: { offset: number; bodyRows: number }
    view: Record<string, never>
  },
} as const
const band = (props: Partial<(typeof BAND)['props']> = {}) => ({ ...BAND, props: { ...BAND.props, ...props } })

const PATH = '/tmp/claude-1001/-home-me/0f1e/tasks/b1.output'
const START = `Command running in background with ID: b1. Output is being written to: ${PATH}`
const NOTE = '<task-notification>\n<task-id>b1</task-id>\n<status>failed</status>\n<summary>exit code 1</summary>\n</task-notification>'

type Row = { role: 'user' | 'assistant'; text: string; toolUses: unknown[]; toolResults?: unknown[]; uuid: string }

function engine(on: On) {
  const rows: Row[] = []
  const state = { file: '', agents: [] as unknown[], agentRows: {} as Record<string, Row[]>, status: [] as (string | undefined)[] }
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', () => ({ value: { command: 'rearview' } }))
  on('ui.status', (_, e) => (state.status.push(e.text), { value: undefined }) as never)
  on('session.info', () => ({ value: { isWorkspaceRemote: false } }) as never)
  on('session.messages', (_, e) => {
    if (e.agentId) return { value: state.agentRows[e.agentId] ?? { deny: 'none' } } as never
    if (e.after) {
      const i = rows.findIndex((r) => r.uuid === e.after)
      return { value: i < 0 ? { deny: 'gone' } : rows.slice(i + 1) } as never
    }
    return { value: rows.slice(-(e.last ?? 4096)) } as never
  })
  on('agent.list', () => ({ value: state.agents }) as never)
  on('fs.stat', (_, e) => (e.path === PATH ? { value: { kind: 'file', size: state.file.length, mtimeMs: 0, isLink: false } } : { deny: 'ENOENT' }) as never)
  on('fs.read', (_, e) => (e.path === PATH ? { value: state.file.slice(e.offset ?? 0, (e.offset ?? 0) + (e.length ?? state.file.length)) } : { deny: 'ENOENT' }) as never)
  const toggle = () => ({ command: 'rearview', args: '' }) as never
  const add = (row: Omit<Row, 'uuid' | 'toolUses'> & { toolUses?: unknown[] }) => rows.push({ toolUses: [], ...row, uuid: `u${rows.length}` })
  return { state, add, toggle }
}


// The rows of the band: each row's runs are Texts of their own, so keep the outer Texts alone.
async function rows(ui: { findAll: (q: { type: 'Text' }) => Promise<{ text?: string }[]> }): Promise<string[]> {
  const all = (await ui.findAll({ type: 'Text' })).map((t) => t.text ?? '')
  const out: string[] = []
  for (const t of all) {
    // A row comes before its runs: a run is a prefix of the row above it.
    if (out.length && out.at(-1)!.startsWith(t)) continue
    if (/^rearview|^\d\d:\d\d:\d\d\.\d{3} |^No background tasks\.$/.test(t)) out.push(t)
  }
  return out
}

test('the stream is off until /rearview, then shows No background tasks.', async ($, on) => {
  const clock = mock.clock(on)
  const { toggle } = engine(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()
  let ui = await $.ui.mount({ ...band(), surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /rearview/ })).toBeUndefined()
  await ui.unmount()

  expect(JSON.stringify(await $.command.run(toggle()))).toContain('Rearview on.')
  for (const surface of ['terminal', 'desktop'] as const) {
    const each = await $.ui.mount({ ...band(), surface })
    expect(await rows(each)).toEqual(['rearview', 'No background tasks.'])
    // The dim dashed rule above the title, across the band's 70 columns.
    expect((await each.find({ type: 'Text', text: /^╌+$/ }))?.text).toBe('╌'.repeat(70))
    await each.unmount()
  }
  expect(JSON.stringify(await $.command.run(toggle()))).toContain('Rearview off.')
  ui = await $.ui.mount({ ...band(), surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /rearview/ })).toBeUndefined()
  await ui.unmount()
})

test('a background shell streams its lines with time, tag and level, then its end row', async ($, on) => {
  const clock = mock.clock(on)
  const { state, add, toggle } = engine(on)
  add({ role: 'assistant', text: '', toolUses: [{ tool_use_id: 't1', tool: 'Bash', input: { command: 'npm run dev', run_in_background: true } }] })
  add({ role: 'user', text: '', toolResults: [{ tool_use_id: 't1', text: START, isError: false }] })
  state.file = 'INF listening\n\x1b[33mWRN\x1b[0m slow\n 10%\r 90%'

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run(toggle())
  await clock.settle()

  const ui = await $.ui.mount({ ...band(), surface: 'terminal' })
  let got = await rows(ui)
  expect(got[0]).toMatch(/^rearview  npm run dev$/)
  expect(got.slice(1).map((r) => r.slice(13))).toEqual(['dev INF listening', 'dev WRN slow'])
  // Only the level word takes the level's colour.
  expect(await ui.find({ type: 'Text', text: 'WRN', color: 'warning' } as never)).toBeDefined()
  // A background shell takes the bashBorder key, on the terminal too.
  expect(await ui.find({ type: 'Text', text: 'npm run dev', color: 'bashBorder' } as never)).toBeDefined()

  state.file += '\nfour\n'
  await clock.advance(1500)
  add({ role: 'user', text: NOTE })
  await clock.advance(1500)
  got = await rows(ui)
  expect(got.slice(-3).map((r) => r.slice(13))).toEqual(['dev  90%', 'dev four', 'dev ── npm run dev exited 1 after 3s ──'])
  for (const r of got) expect(r.length).toBeLessThanOrEqual(70)

  await clock.advance(31_000)
  expect(await rows(ui)).toEqual(['rearview', 'No background tasks.'])
  await ui.unmount()
})

test('a subagent streams its tool calls only, the tool name bold in its key', async ($, on) => {
  const clock = mock.clock(on)
  const { state, toggle } = engine(on)
  state.agents = [{ id: 'a1', description: 'Find the parser', type: 'Explore', status: 'running', taskStatus: 'running', label: '', startTime: clock.now() - 65_000, kind: 'local_agent' }]
  state.agentRows.a1 = [
    { role: 'assistant', text: 'Looking around.', toolUses: [{ tool_use_id: 'x', tool: 'Read', input: { file_path: 'src/a.ts' } }], uuid: 'v1' },
    { role: 'assistant', text: '', toolUses: [{ tool_use_id: 'y', tool: 'Grep', input: { pattern: 'refresh' } }], uuid: 'v2' },
  ]
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run(toggle())
  await clock.settle()
  await clock.advance(1500)
  const ui = await $.ui.mount({ ...band(), surface: 'desktop' })
  const got = await rows(ui)
  expect(got.slice(1).map((r) => r.slice(13))).toEqual(['Explore Read src/a.ts', 'Explore Grep refresh'])
  expect(await ui.find({ type: 'Text', text: 'Read', color: 'suggestion', bold: true } as never)).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Explore', color: 'planMode' } as never)).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Looking around/ })).toBeUndefined()

  state.agents = [{ ...(state.agents[0] as object), status: 'completed', taskStatus: 'completed' }]
  await clock.advance(1500)
  expect((await rows(ui)).at(-1)?.slice(13)).toBe('Explore ── Find the parser done after 1m 8s ──')
  await ui.unmount()
})

test('the rows setting caps the log rows; collapsed, the newest line goes to the status line', { options: { rows: 2 } }, async ($, on) => {
  const clock = mock.clock(on)
  const { state, add, toggle } = engine(on)
  add({ role: 'user', text: '', toolResults: [{ tool_use_id: 't1', text: START, isError: false }] })
  state.file = 'a\nb\nERROR c\nd\n'
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run(toggle())
  await clock.settle()
  let ui = await $.ui.mount({ ...band(), surface: 'terminal' })
  expect((await rows(ui)).slice(1).map((r) => r.slice(13))).toEqual(['b1 ERROR c', 'b1 d'])
  await ui.unmount()
  // The rule, the title and one row need 3 rows: with 2 the band draws nothing of rearview.
  ui = await $.ui.mount({ ...band({ maxRows: 2 }), surface: 'terminal' })
  expect(await rows(ui)).toEqual([])
  await ui.unmount()
  ui = await $.ui.mount({ ...band({ maxRows: 3 }), surface: 'terminal' })
  expect(await rows(ui)).toHaveLength(2)
  await ui.unmount()

  ui = await $.ui.mount({ ...band({ isCollapsed: true }), surface: 'terminal' })
  expect(state.status.at(-1)).toMatch(/^rearview \d\d:\d\d:\d\d\.\d{3} b1 d · 1 ERR$/)
  await ui.unmount()
  // The same text again does not reach the status line.
  const calls = state.status.length
  ui = await $.ui.mount({ ...band({ isCollapsed: true }), surface: 'terminal' })
  expect(state.status).toHaveLength(calls)
  await ui.unmount()
  ui = await $.ui.mount({ ...band(), surface: 'terminal' })
  expect(state.status.at(-1)).toBeUndefined()
  await ui.unmount()
  // A survey above the prompt takes the band, with the stream on.
  ui = await $.ui.mount({ ...band({ hasSurvey: true }), surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /rearview/ })).toBeUndefined()
  await ui.unmount()
})

test('a shell that ended before the first read stays out', async ($, on) => {
  const clock = mock.clock(on)
  const { add, toggle } = engine(on)
  add({ role: 'user', text: '', toolResults: [{ tool_use_id: 't1', text: START, isError: false }] })
  add({ role: 'user', text: NOTE })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run(toggle())
  await clock.settle()
  const ui = await $.ui.mount({ ...band(), surface: 'desktop' })
  expect(await rows(ui)).toEqual(['rearview', 'No background tasks.'])
  await ui.unmount()
})

test('every row fits a narrow band', async ($, on) => {
  const clock = mock.clock(on)
  const { state, add, toggle } = engine(on)
  add({ role: 'assistant', text: '', toolUses: [{ tool_use_id: 't1', tool: 'Bash', input: { command: 'npm run build -- --verbose' } }] })
  add({ role: 'user', text: '', toolResults: [{ tool_use_id: 't1', text: START, isError: false }] })
  state.file = 'src/cart.ts(42,7): error TS2322: Type string is not assignable to type number\n'
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run(toggle())
  await clock.settle()
  for (const cols of [1, 8, 20, 30]) {
    const ui = await $.ui.mount({ ...band({ bodyColumns: cols }), surface: 'terminal' })
    for (const t of await ui.findAll({ type: 'Text' })) expect([...(t.text ?? '')].length).toBeLessThanOrEqual(cols)
    await ui.unmount()
  }
})

test("the band list moves rearview's row last and keeps the others in order", async ($, on) => {
  mock.clock(on)
  engine(on)
  const row = (plugin: string) => ({ plugin, tree: { type: 'Text', props: {}, children: [plugin] } })
  const props = { ...BAND.props, rows: [row('pullywog'), row('rearview'), row('hairline')] }
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ plugin: 'rearview', component: 'AbovePromptList', props, surface } as never)
    const texts = (await ui.findAll({ type: 'Text' })).map((t) => t.text)
    expect(texts).toEqual(['pullywog', 'hairline', 'rearview'])
    await ui.unmount()
  }
})

test('after a hot reload a subagent logs no tool call twice', async ($, on) => {
  const clock = mock.clock(on)
  const { state } = engine(on)
  // What the code before the reload stored: the subagent's task, its tool call x already in the log.
  const stored: Record<string, unknown> = {
    tasks: { shape: 'tasks-5', value: [{ key: 'agent:a1', kind: 'Explore', tag: 'Explore', label: 'Find', color: 0, startedAt: clock.now(), status: 'running', tools: ['x'], partial: '' }] },
    log: { shape: 'log-1', value: [{ at: clock.now(), source: 'agent:a1', tag: 'Explore', color: 0, kind: 'tool', text: 'Read src/a.ts' }] },
    isOn: { shape: 'on-1', value: true },
  }
  // Copies the engine's stored `{ shape, value }` wrapper of a Shaped atom; the test breaks if that wrapper changes.
  let version = 1
  on('state.get', (_, e) => ({ value: { value: stored[(e as { key: string }).key], version } }) as never)
  on('state.set', (_, e) => {
    const s = e as { key: string; value: unknown }
    stored[s.key] = s.value
    return { value: { isSet: true, version: ++version } } as never
  })
  state.agents = [{ id: 'a1', description: 'Find', type: 'Explore', status: 'running', taskStatus: 'running', label: '', startTime: clock.now(), kind: 'local_agent' }]
  state.agentRows.a1 = [
    { role: 'assistant', text: '', toolUses: [{ tool_use_id: 'x', tool: 'Read', input: { file_path: 'src/a.ts' } }], uuid: 'v1' },
    { role: 'assistant', text: '', toolUses: [{ tool_use_id: 'y', tool: 'Grep', input: { pattern: 'auth' } }], uuid: 'v2' },
  ]
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()
  await clock.advance(1500)
  const ui = await $.ui.mount({ ...band(), surface: 'terminal' })
  expect((await rows(ui)).slice(1).map((r) => r.slice(13))).toEqual(['Explore Read src/a.ts', 'Explore Grep auth'])
  await ui.unmount()
})

test('an output file that is gone gives one warning row', async ($, on) => {
  const clock = mock.clock(on)
  const { add, toggle } = engine(on)
  add({ role: 'user', text: '', toolResults: [{ tool_use_id: 't1', text: START.replace(PATH, '/tmp/gone/b1.output'), isError: false }] })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run(toggle())
  await clock.settle()
  await clock.advance(4500)
  const ui = await $.ui.mount({ ...band(), surface: 'terminal' })
  expect((await rows(ui)).slice(1).map((r) => r.slice(13))).toEqual(['b1 ⚠ b1 output file is gone, tail stopped'])
  await ui.unmount()
})

test('a foreground Bash call logs its last 20 lines and its end row when it ends', async ($, on) => {
  const clock = mock.clock(on)
  const { add, toggle } = engine(on)
  add({ role: 'user', text: 'hi' })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run(toggle())
  await clock.settle()
  const out = Array.from({ length: 25 }, (_, i) => `out ${i}`).join('\n')
  add({ role: 'assistant', text: '', toolUses: [{ tool_use_id: 'f1', tool: 'Bash', input: { command: 'cd web && npm run build' } }] })
  add({ role: 'user', text: '', toolResults: [{ tool_use_id: 'f1', text: `Exit code 2\n${out}`, isError: true, result: { stdout: out, stderr: 'ERROR boom', interrupted: false } }] })
  // A call moved to the background streams from its output file and stays out of this path.
  add({ role: 'assistant', text: '', toolUses: [{ tool_use_id: 'f2', tool: 'Bash', input: { command: 'npm run dev', run_in_background: true } }] })
  add({ role: 'user', text: '', toolResults: [{ tool_use_id: 'f2', text: 'Command running in background', isError: false }] })
  await clock.advance(1500)
  const got = await $.ui.mount({ ...band({ maxRows: 40 }), surface: 'terminal' })
  const rs = (await rows(got)).slice(1).map((r) => r.slice(13))
  await got.unmount()
  expect(rs.at(-1)).toBe('build ── cd web && npm run build exited 2 ──')
  expect(rs.at(-2)).toBe('build ERROR boom')
  expect(rs.at(-3)).toBe('build out 24')
  expect(rs.filter((r) => r.startsWith('dev'))).toEqual([])
})

test('a foreground call already in the stored list is not logged again', async ($, on) => {
  const clock = mock.clock(on)
  const { add } = engine(on)
  add({ role: 'user', text: 'hi' })
  const stored: Record<string, unknown> = { isOn: { shape: 'on-1', value: true }, foreground: { shape: 'foreground-2', value: ['f1'] } }
  let version = 1
  on('state.get', (_, e) => ({ value: { value: stored[(e as { key: string }).key], version } }) as never)
  on('state.set', (_, e) => {
    const s = e as { key: string; value: unknown }
    stored[s.key] = s.value
    return { value: { isSet: true, version: ++version } } as never
  })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()
  add({ role: 'assistant', text: '', toolUses: [{ tool_use_id: 'f1', tool: 'Bash', input: { command: 'ls' } }] })
  add({ role: 'user', text: '', toolResults: [{ tool_use_id: 'f1', text: 'a.txt', isError: false }] })
  await clock.advance(1500)
  const ui = await $.ui.mount({ ...band(), surface: 'terminal' })
  expect(await rows(ui)).toEqual(['rearview', 'No background tasks.'])
  await ui.unmount()
})

test('after a reload the first read logs a foreground call the stored list does not hold', async ($, on) => {
  const clock = mock.clock(on)
  const { add } = engine(on)
  // Copies the engine's stored `{ shape, value }` wrapper; the test breaks if that wrapper changes.
  const stored: Record<string, unknown> = { isOn: { shape: 'on-1', value: true }, foreground: { shape: 'foreground-2', value: ['old'] } }
  let version = 1
  on('state.get', (_, e) => ({ value: { value: stored[(e as { key: string }).key], version } }) as never)
  on('state.set', (_, e) => {
    const s = e as { key: string; value: unknown }
    stored[s.key] = s.value
    return { value: { isSet: true, version: ++version } } as never
  })
  for (const id of ['old', 'new']) {
    add({ role: 'assistant', text: '', toolUses: [{ tool_use_id: id, tool: 'Bash', input: { command: `echo ${id}` } }] })
    add({ role: 'user', text: '', toolResults: [{ tool_use_id: id, text: id, isError: false }] })
  }
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()
  await clock.advance(1500)
  const ui = await $.ui.mount({ ...band(), surface: 'terminal' })
  expect((await rows(ui)).slice(1).map((r) => r.slice(13))).toEqual(['echo new', 'echo ── echo new done ──'])
  await ui.unmount()
  expect((stored.foreground as { value: string[] }).value).toEqual(['old', 'new'])
})

test('the first read of a session takes the foreground calls already ended as logged', async ($, on) => {
  const clock = mock.clock(on)
  const { add, toggle } = engine(on)
  add({ role: 'assistant', text: '', toolUses: [{ tool_use_id: 'f0', tool: 'Bash', input: { command: 'ls' } }] })
  add({ role: 'user', text: '', toolResults: [{ tool_use_id: 'f0', text: 'a.txt', isError: false }] })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run(toggle())
  await clock.settle()
  await clock.advance(1500)
  const ui = await $.ui.mount({ ...band(), surface: 'terminal' })
  expect(await rows(ui)).toEqual(['rearview', 'No background tasks.'])
  await ui.unmount()
})

test('after a reload with 250 foreground calls in the window, only the call after the newest stored ID is logged', async ($, on) => {
  const clock = mock.clock(on)
  const { add } = engine(on)
  const ids = Array.from({ length: 251 }, (_, i) => `c${i}`)
  // Copies the engine's stored `{ shape, value }` wrapper; the test breaks if that wrapper changes.
  const stored: Record<string, unknown> = { isOn: { shape: 'on-1', value: true }, foreground: { shape: 'foreground-2', value: ids.slice(50, 250) } }
  let version = 1
  on('state.get', (_, e) => ({ value: { value: stored[(e as { key: string }).key], version } }) as never)
  on('state.set', (_, e) => {
    const s = e as { key: string; value: unknown }
    stored[s.key] = s.value
    return { value: { isSet: true, version: ++version } } as never
  })
  for (const id of ids) {
    add({ role: 'assistant', text: '', toolUses: [{ tool_use_id: id, tool: 'Bash', input: { command: `echo ${id}` } }] })
    add({ role: 'user', text: '', toolResults: [{ tool_use_id: id, text: id, isError: false }] })
  }
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()
  await clock.advance(1500)
  const ui = await $.ui.mount({ ...band(), surface: 'terminal' })
  expect((await rows(ui)).slice(1).map((r) => r.slice(13))).toEqual(['echo c250', 'echo ── echo c250 done ──'])
  await ui.unmount()
  expect((stored.foreground as { value: string[] }).value).toEqual(ids.slice(-200))
})

test('a foreground call shows its last 20 lines with text, blank lines left out first', { options: { rows: 30 } }, async ($, on) => {
  const clock = mock.clock(on)
  const { add, toggle } = engine(on)
  add({ role: 'user', text: 'hi' })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run(toggle())
  await clock.settle()
  const out = Array.from({ length: 40 }, (_, i) => (i % 2 ? '' : `l${i}`)).join('\n')
  add({ role: 'assistant', text: '', toolUses: [{ tool_use_id: 'f1', tool: 'Bash', input: { command: 'make' } }] })
  add({ role: 'user', text: '', toolResults: [{ tool_use_id: 'f1', text: out, isError: false, result: { stdout: out, stderr: '' } }] })
  await clock.advance(1500)
  const ui = await $.ui.mount({ ...band({ maxRows: 40 }), surface: 'terminal' })
  const got = (await rows(ui)).slice(1).map((r) => r.slice(13))
  await ui.unmount()
  expect(got.filter((r) => !r.includes('──'))).toHaveLength(20)
})

test("a subagent's final report gets a handback row in the claude key", async ($, on) => {
  const clock = mock.clock(on)
  const { state, add, toggle } = engine(on)
  add({ role: 'user', text: 'hi' })
  state.agents = [{ id: 'a1', description: 'Find the parser', type: 'Explore', status: 'running', taskStatus: 'running', label: '', startTime: clock.now(), kind: 'local_agent' }]
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run(toggle())
  await clock.settle()
  add({ role: 'assistant', text: '', toolUses: [{ tool_use_id: 'g1', tool: 'Agent', input: { description: 'Find the parser', subagent_type: 'Explore', prompt: 'x' } }] })
  add({ role: 'assistant', text: '', toolUses: [{ tool_use_id: 'g2', tool: 'Agent', input: { description: 'Later', subagent_type: 'Explore', prompt: 'y' } }] })
  add({ role: 'user', text: '', toolResults: [
    { tool_use_id: 'g1', text: '\nThe parser is in src/parse.ts.\nMore detail.', isError: false },
    { tool_use_id: 'g2', text: 'Async agent launched successfully.', isError: false, result: { status: 'async_launched' } },
  ] })
  await clock.advance(1500)
  const ui = await $.ui.mount({ ...band(), surface: 'terminal' })
  const got = (await rows(ui)).map((r) => r.slice(13))
  expect(got.filter((r) => r.includes('handback'))).toEqual(['Explore handback: The parser is in src/parse.ts.'])
  expect(await ui.find({ type: 'Text', text: 'handback:', color: 'claude', bold: true } as never)).toBeDefined()
  await ui.unmount()
})

test('a foreground cat of a TypeScript file colours its code; tasks of one kind cycle shades', { options: { rows: 30 } }, async ($, on) => {
  const clock = mock.clock(on)
  const { add, toggle } = engine(on)
  add({ role: 'user', text: 'hi' })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run(toggle())
  await clock.settle()
  for (const [id, command, out] of [['f1', 'cat src/a.ts', 'const n = 42 // why'], ['f2', 'echo b', 'b'], ['f3', 'echo c', 'c']]) {
    add({ role: 'assistant', text: '', toolUses: [{ tool_use_id: id, tool: 'Bash', input: { command } }] })
    add({ role: 'user', text: '', toolResults: [{ tool_use_id: id, text: out, isError: false, result: { stdout: out, stderr: '' } }] })
  }
  await clock.advance(1500)
  const ui = await $.ui.mount({ ...band(), surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: 'const', color: 'autoAccept', bold: true } as never)).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '42', color: 'claude' } as never)).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '// why', color: 'inactive' } as never)).toBeDefined()
  // Three foreground calls: plain, bold, dim, all in the ide key.
  const titles = await ui.findAll({ type: 'Text', color: 'ide' } as never) as unknown as { text?: string; props: { bold?: boolean; dimColor?: boolean } }[]
  const shade = (t: string) => titles.find((x) => x.text === t)?.props
  expect(shade('cat src/a.ts')).toMatchObject({ bold: false, dimColor: false })
  expect(shade('echo b')).toMatchObject({ bold: true, dimColor: false })
  expect(shade('echo c')).toMatchObject({ bold: false, dimColor: true })
  await ui.unmount()
})

test('a handback goes to the agent the Agent call spawned, also when two share a description', async ($, on) => {
  const clock = mock.clock(on)
  const { state, add, toggle } = engine(on)
  add({ role: 'user', text: 'hi' })
  state.agents = ['a1', 'a2'].map((id) => ({ id, description: 'Same', type: id === 'a1' ? 'Explore' : 'Plan', status: 'running', taskStatus: 'running', label: '', startTime: clock.now(), kind: 'local_agent' }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run(toggle())
  await clock.settle()
  add({ role: 'assistant', text: '', toolUses: ['a1', 'a2'].map((id) => ({ tool_use_id: `g${id}`, tool: 'Agent', agentId: id, input: { description: 'Same', subagent_type: 'x', prompt: 'p' } })) })
  add({ role: 'user', text: '', toolResults: [{ tool_use_id: 'ga1', text: 'from one', isError: false }] })
  await clock.advance(1500)
  const ui = await $.ui.mount({ ...band(), surface: 'terminal' })
  expect((await rows(ui)).map((r) => r.slice(13)).filter((r) => r.includes('handback'))).toEqual(['Explore handback: from one'])
  await ui.unmount()
})
