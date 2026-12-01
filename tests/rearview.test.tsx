import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

const PANE = {
  plugin: 'rearview',
  component: 'Pane',
  requestId: 'rearview',
  props: {
    title: 'Rearview',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 30 },
    view: {},
  },
} as const

const PATH = '/tmp/claude-1001/-home-me/0f1e/tasks/b1.output'
const START = `Command running in background with ID: b1. Output is being written to: ${PATH}`
const NOTE = '<task-notification>\n<task-id>b1</task-id>\n<status>failed</status>\n<summary>exit code 1</summary>\n</task-notification>'

type Row = { role: 'user' | 'assistant'; text: string; toolUses: unknown[]; toolResults?: unknown[]; uuid: string }

function engine(on: On) {
  const rows: Row[] = []
  const state = { file: '', agents: [] as unknown[], agentRows: {} as Record<string, Row[]>, opened: 0, agentLast: 0 }
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', () => ({ value: { command: 'rearview' } }))
  on('ui.open', () => (state.opened++, { value: { isPlaced: true } }))
  on('session.info', () => ({ value: { isWorkspaceRemote: false } }) as never)
  on('session.messages', (_, e) => {
    if (e.agentId) state.agentLast = e.last ?? 0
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
  const add = (row: Omit<Row, 'uuid' | 'toolUses'> & { toolUses?: unknown[] }) => rows.push({ toolUses: [], ...row, uuid: `u${rows.length}` })
  return { state, add }
}

test('a background shell shows its tail in cards, then lingers dim with its status', async ($, on) => {
  const clock = mock.clock(on)
  const { state, add } = engine(on)
  add({ role: 'user', text: '', toolResults: [{ tool_use_id: 't1', text: START, isError: false }] })
  state.file = 'one\ntwo\n\x1b[31mthree\x1b[0m\n 10%\r 90%'

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()
  // Manual open only: a task starting does not open the pane.
  expect(state.opened).toBe(0)

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /^╭─+╮$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^│  BASH  b1 +\d+s │$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^│ three +│$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^│ +90% +│$/ })).toBeDefined()

  state.file += '\nfour\n'
  await clock.advance(1500)
  expect(await ui.find({ type: 'Text', text: /^│ four +│$/ })).toBeDefined()

  add({ role: 'user', text: NOTE })
  await clock.advance(1500)
  expect(await ui.find({ type: 'Text', text: /^│  BASH  b1 +exit 1 · \d+s ago │$/ })).toBeDefined()

  await clock.advance(31_000)
  expect((await ui.find({ type: 'Text' }))?.text).toBe('No background tasks.')
  await ui.unmount()
})

test('a shell that ended before the first read stays out', async ($, on) => {
  const clock = mock.clock(on)
  const { state, add } = engine(on)
  add({ role: 'user', text: '', toolResults: [{ tool_use_id: 't1', text: START, isError: false }] })
  add({ role: 'user', text: NOTE })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()
  expect(state.opened).toBe(0)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ type: 'Text' }))?.text).toBe('No background tasks.')
  await ui.unmount()
})

test('a subagent shows its last tool calls, no prose', { options: { agentLines: 3 } }, async ($, on) => {
  const clock = mock.clock(on)
  const { state } = engine(on)
  state.agents = [{ id: 'a1', description: 'Find the parser', type: 'Explore', status: 'running', taskStatus: 'running', label: '', startTime: clock.now() - 65_000, kind: 'local_agent' }]
  state.agentRows.a1 = [
    { role: 'assistant', text: 'Looking around.', toolUses: [{ tool_use_id: 'x', tool: 'Read', input: { file_path: 'src/a.ts' } }], uuid: 'v1' },
    { role: 'assistant', text: '', toolUses: [{ tool_use_id: 'y', tool: 'Bash', input: { command: 'npm test' } }], uuid: 'v2' },
  ]

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()
  for (const surface of ['terminal', 'desktop', 'vscode'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ type: 'Text', text: /^│  EXPLORE  Find the parser +1m 5s │$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^│ Read src\/a\.ts +│$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^│ Bash npm test +│$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /Looking around/ })).toBeUndefined()
    await ui.unmount()
  }

  state.agents = [{ ...(state.agents[0] as object), status: 'completed', taskStatus: 'completed' }]
  await clock.advance(1500)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /^│  EXPLORE  Find the parser +done · 0s ago │$/ })).toBeDefined()
  await ui.unmount()
})

test('/rearview opens the pane', async ($, on) => {
  mock.clock(on)
  const { state } = engine(on)
  const ran = await $.command.run({ command: 'rearview', args: '' } as never)
  expect(state.opened).toBe(1)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text' }))?.text).toBe('No background tasks.')
  await ui.unmount()
  expect(JSON.stringify(ran)).toContain('Rearview opened.')
})

test('the rail layout stacks each header over its tail', { options: { layout: 'rail' } }, async ($, on) => {
  const clock = mock.clock(on)
  const { state, add } = engine(on)
  add({ role: 'user', text: '', toolResults: [{ tool_use_id: 't1', text: START, isError: false }] })
  state.file = 'one\ntwo\n'
  state.agents = [{ id: 'a1', description: 'Find the parser', type: 'Explore', status: 'running', taskStatus: 'running', label: '', startTime: clock.now(), kind: 'local_agent' }]
  state.agentRows.a1 = [{ role: 'assistant', text: '', toolUses: [{ tool_use_id: 'x', tool: 'Grep', input: { pattern: 'refresh' } }], uuid: 'v1' }]

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    // The rows alone: each row's runs are Texts of their own, and none of them starts with the bar and a space.
    const texts = (await ui.findAll({ type: 'Text' })).map((t) => t.text ?? '').filter((t) => /^(▎ |$)/.test(t))
    const at = (re: RegExp) => texts.findIndex((t) => re.test(t))
    expect(at(/^▎ b1 +bash · \d+s$/)).toBeGreaterThan(-1)
    expect(at(/^▎ one$/)).toBe(at(/^▎ b1 /) + 1)
    expect(at(/^▎ two$/)).toBe(at(/^▎ b1 /) + 2)
    expect(at(/^▎ Find the parser +Explore · \d+s$/)).toBeGreaterThan(at(/^▎ two$/))
    expect(at(/^▎ Grep refresh$/)).toBe(at(/^▎ Find the parser/) + 1)
    await ui.unmount()
  }

  add({ role: 'user', text: NOTE })
  await clock.advance(1500)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /^▎ b1 +bash · exit 1 · \d+s ago$/ })).toBeDefined()
  await ui.unmount()
})

test('the pane caps its tasks with a +N more row, and reads enough subagent rows', { options: { agentLines: 10 } }, async ($, on) => {
  const clock = mock.clock(on)
  const { state } = engine(on)
  state.agents = Array.from({ length: 12 }, (_, i) => ({ id: `a${i}`, description: `job ${i}`, type: 'Explore', status: 'running', taskStatus: 'running', label: '', startTime: clock.now(), kind: 'local_agent' }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()
  expect(state.agentLast).toBe(30)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: '+2 more' })).toBeDefined()
  await ui.unmount()
})

test('the scrolling pane has no row cap', { options: { agentLines: 10 } }, async ($, on) => {
  const clock = mock.clock(on)
  const { state } = engine(on)
  state.agents = Array.from({ length: 6 }, (_, i) => ({ id: `a${i}`, description: `job ${i}`, type: 'Explore', status: 'running', taskStatus: 'running', label: '', startTime: clock.now(), kind: 'local_agent' }))
  for (let i = 0; i < 6; i++) {
    state.agentRows[`a${i}`] = Array.from({ length: 10 }, (_, j) => ({ role: 'assistant' as const, text: '', toolUses: [{ tool_use_id: `${j}`, tool: 'Read', input: { file_path: `f${j}` } }], uuid: `v${i}-${j}` }))
  }
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /^│  EXPLORE  job 5 / })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /more$/ })).toBeUndefined()
  await ui.unmount()
})
