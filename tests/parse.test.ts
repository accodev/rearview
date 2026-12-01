import { expect, test } from 'claude-code/testing'
import { appendTail, cleanLine, emptyTail, parseNotification, parseStart, readPlan, tailRows, toolLine, FIRST_READ, READ_MAX } from '../claude/parse.ts'

const START = 'Command running in background with ID: btlb50s1a. Output is being written to: /tmp/claude-1001/-home-me-code/0f1e/tasks/btlb50s1a.output'

test('the start line names the ID and the output file', () => {
  expect(parseStart(START)).toEqual({ id: 'btlb50s1a', path: '/tmp/claude-1001/-home-me-code/0f1e/tasks/btlb50s1a.output' })
  expect(parseStart(`${START}.`)?.path).toMatch(/btlb50s1a\.output$/)
  expect(parseStart('with ID: b1. Output is being written to: C:\\Users\\A B\\tasks\\b1.output')?.path).toBe('C:\\Users\\A B\\tasks\\b1.output')
  expect(parseStart('Command completed with exit code 0')).toBeNull()
})

test('a notification ends a shell with its status', () => {
  const text = [
    '<task-notification>', '<task-id>btlb50s1a</task-id>', '<tool-use-id>toolu_1</tool-use-id>',
    '<output-file>/tmp/x/btlb50s1a.output</output-file>', '<status>completed</status>',
    '<summary>Background command "npm test" completed (exit code 0)</summary>', '</task-notification>',
    '<task-notification><task-id>b2</task-id><status>killed</status></task-notification>',
    '<task-notification><task-id>b3</task-id><status>failed</status></task-notification>',
  ].join('\n')
  expect(parseNotification(text)).toEqual([
    { id: 'btlb50s1a', status: 'done', path: '/tmp/x/btlb50s1a.output', exit: 0 },
    { id: 'b2', status: 'killed' },
    { id: 'b3', status: 'failed' },
  ])
  expect(parseNotification('<task-notification><status>completed</status></task-notification>')).toEqual([])
})

test('the tail keeps the last lines and the line still being written', () => {
  let tail = appendTail(emptyTail(), 'a\nb\nc', 2)
  expect(tail).toEqual({ lines: ['a', 'b'], partial: 'c' })
  tail = appendTail(tail, 'd\n', 2)
  expect(tail).toEqual({ lines: ['b', 'cd'], partial: '' })
  expect(tailRows(appendTail(tail, 'e', 2), 2)).toEqual(['cd', 'e'])
})

test('ANSI escapes and progress overwrites leave the text drawn last', () => {
  expect(cleanLine('\x1b[32mok\x1b[0m')).toBe('ok')
  expect(cleanLine(' 10%\r 50%\r100%')).toBe('100%')
  expect(cleanLine('done\r')).toBe('done')
  // A \r\n split across two reads.
  expect(appendTail(appendTail(emptyTail(), 'x\r', 5), '\ny\n', 5).lines).toEqual(['x', 'y'])
})

test('reads only what the file added, from 0 after a truncation', () => {
  expect(readPlan(undefined, 100)).toEqual({ from: 0, ranges: [{ offset: 0, length: 100 }] })
  expect(readPlan(undefined, FIRST_READ + 10).from).toBe(10)
  expect(readPlan(100, 150).ranges).toEqual([{ offset: 100, length: 50 }])
  expect(readPlan(100, 40).ranges).toEqual([{ offset: 0, length: 40 }])
  expect(readPlan(0, READ_MAX + 1).ranges).toHaveLength(2)
})

test('tool steps', () => {
  expect(toolLine('Bash', { command: 'npm test\nmore', description: 'run' })).toBe('Bash npm test')
  expect(toolLine('Read', { file_path: 'src/a.ts' })).toBe('Read src/a.ts')
  expect(toolLine('TodoWrite', {})).toBe('TodoWrite')
})

test('a notification carries the exit code its summary names', () => {
  const note = (summary: string) => `<task-notification>\n<task-id>b1</task-id>\n<status>failed</status>\n<summary>${summary}</summary>\n</task-notification>`
  expect(parseNotification(note('Background command "npm test" failed (exit code 2)'))[0]?.exit).toBe(2)
  expect(parseNotification(note('exit code 1'))[0]?.exit).toBe(1)
  expect(parseNotification(note('killed'))[0]?.exit).toBeUndefined()
})

test('a tab becomes spaces', () => {
  expect(cleanLine('a\tb')).toBe('a  b')
})
