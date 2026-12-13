import { expect, test } from 'claude-code/testing'
import { cleanLine, parseNotification, parseStart, readPlan, toolLine, FIRST_READ, READ_MAX } from '../claude/parse.ts'
import { endText, highlights, lineEntries, levelOf, sourceTag } from '../claude/stream.ts'
import { codeSpans, langOfCommand, langOfLine } from '../claude/syntax.ts'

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

test('bare level words count only in capitals, marked ones in any case', () => {
  expect(levelOf('more info here')).toBeUndefined()
  expect(levelOf('No error found')).toBeUndefined()
  expect(levelOf('a warning about x')).toBeUndefined()
  expect(levelOf('Error: boom')?.level).toBe('err')
  expect(levelOf('x [Info] y')?.level).toBe('inf')
  expect(levelOf('12:00 INFO up')?.level).toBe('inf')
})

test('a chain is named by its last command', () => {
  expect(sourceTag('cd web && npm run build')).toBe('build')
  expect(sourceTag('cd web; pytest -x')).toBe('pytest')
  expect(sourceTag('npm run build || exit 1')).toBe('build')
  expect(sourceTag('cd a; make || true')).toBe('make')
  expect(sourceTag('bash -c "a; b"')).toBe('bash')
})

test('levels, source tags and end rows', () => {
  expect(levelOf('12:00 WRN slow request')?.level).toBe('wrn')
  expect(levelOf('[warn] disk')?.level).toBe('wrn')
  expect(levelOf('ts=1 level=error msg=x')).toEqual({ level: 'err', index: 11, length: 5 })
  expect(levelOf('FATAL: pool')?.level).toBe('crt')
  expect(levelOf('debug mode')).toBeUndefined()
  expect(levelOf('DEBUG mode')?.level).toBe('dbg')
  expect(levelOf('AssertionError: expected 90')).toBeUndefined()
  expect(levelOf('✓ cart.test.ts')).toBeUndefined()
  expect(sourceTag('npm run dev')).toBe('dev')
  expect(sourceTag('npm test')).toBe('test')
  expect(sourceTag('pnpm run --silent build')).toBe('build')
  expect(sourceTag('NODE_ENV=test ./scripts/check.sh --all')).toBe('check.sh')
  expect(sourceTag('pytest -x')).toBe('pytest')
  expect(endText('npm run build', 'failed', 1, 6_400)).toBe('── npm run build exited 1 after 6s ──')
  expect(endText('npm test', 'done', 0, 7_000)).toBe('── npm test done after 7s ──')
  expect(endText('b1', 'killed', undefined, 1_000)).toBe('── b1 killed after 1s ──')
})

test('ANSI escapes and progress overwrites leave the text drawn last', () => {
  expect(cleanLine('\x1b[32mok\x1b[0m')).toBe('ok')
  expect(cleanLine(' 10%\r 50%\r100%')).toBe('100%')
  expect(cleanLine('done\r')).toBe('done')
  // A \r\n split across two reads leaves the \r at the end of the line.
  expect(cleanLine('x\r')).toBe('x')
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

test('blank and whitespace lines never enter the log', () => {
  const from = { key: 'k', tag: 'dev', color: 0 }
  expect(lineEntries(from, ['a', '', '   ', '\x1b[0m', ' \r ', 'b'], 0).map((e) => e.text)).toEqual(['a', 'b'])
})

const marks = (line: string) => highlights(line).map((h) => [line.slice(h.index, h.index + h.length), h.mark])

test('highlights mark words, durations and URLs, never the whole line', () => {
  expect(marks('  VITE v6.2.0  ready in 412 ms')).toEqual([['ready', 'inf'], ['412 ms', 'dim']])
  expect(marks('  ➜  Local:   http://localhost:5173/')).toEqual([['http://localhost:5173/', 'url']])
  expect(marks(' ✓ src/cart.test.ts (12 tests) 84ms')).toEqual([['✓', 'inf'], ['84ms', 'dim']])
  expect(marks('npm warn deprecated inflight@1.0.6: not supported')).toEqual([['warn', 'wrn'], ['deprecated', 'wrn']])
  expect(marks(' ✗ src/checkout.test.ts > applies coupon')).toEqual([['✗', 'err']])
  expect(marks('AssertionError: expected 90 to be 81')).toEqual([['AssertionError', 'err']])
  expect(marks("src/cart.ts(42,7): error TS2322: Type 'string'")).toEqual([['error', 'err'], ['TS2322', 'err']])
  expect(marks(' Test Files  1 failed | 3 passed (4)')).toEqual([['failed', 'err'], ['passed', 'inf']])
  expect(marks('npm ERR! code 1 × FAIL in 1.2s')).toEqual([['ERR', 'err'], ['×', 'err'], ['FAIL', 'err'], ['1.2s', 'dim']])
  expect(marks('see https://example.com/a).')).toEqual([['https://example.com/a', 'url']])
})

test('highlights take whole words only', () => {
  expect(marks('errorHandler warnings unready PASSWORD v1.0.6s')).toEqual([])
  expect(marks('TS23220 xTS2322')).toEqual([])
})

test('level words and red, yellow and green highlight words are bold', () => {
  expect(highlights('ERROR failed 84ms http://a.io ✓').map((h) => h.bold === true)).toEqual([true, true, false, false, true])
})

test('words in paths, flags and numbers stay plain; level words draw alike', () => {
  for (const l of ['/src/components/error.tsx', 'src/utils/warn.ts', './error-boundary', 'fix/failed-login', '--fail-on-warn', 'ready-check', '1920×1080', 'a✓b'])
    expect(marks(l)).toEqual([])
  expect(marks('build failure: FAILED, success ok succeeded SUCCESS')).toEqual([['failure', 'err'], ['FAILED', 'err'], ['success', 'inf'], ['succeeded', 'inf'], ['SUCCESS', 'inf']])
  expect(highlights('WARN first WARN second').map((h) => h.bold === true)).toEqual([true])
  expect(marks('ok: error.')).toEqual([['error', 'err']])
})

test('a slash joins counts and results, never path parts; Maven and Gradle results mark', () => {
  expect(marks('3 passed/1 failed')).toEqual([['passed', 'inf'], ['failed', 'err']])
  expect(marks('passed/failed')).toEqual([['passed', 'inf'], ['failed', 'err']])
  for (const l of ['src/utils/warn.ts', 'src/error/x', 'a/failed', 'error/a']) expect(marks(l)).toEqual([])
  expect(marks('[INFO] BUILD FAILURE')).toEqual([['INFO', 'inf'], ['FAILURE', 'err']])
  expect(marks('BUILD SUCCESSFUL in 4s')).toEqual([['SUCCESSFUL', 'inf'], ['4s', 'dim']])
})

test('words inside a URL or a path of counts stay plain; the URL keeps its mark', () => {
  expect(marks('see https://ci.io/runs/42/failed')).toEqual([['https://ci.io/runs/42/failed', 'url']])
  expect(marks('https://x.io/a?status=error')).toEqual([['https://x.io/a?status=error', 'url']])
  expect(marks('GET /api/v1/jobs/123/failed')).toEqual([])
  expect(marks('3 passed/1 failed')).toEqual([['passed', 'inf'], ['failed', 'err']])
})

test('syntax: a language from the command or the line shape, spans per tone', () => {
  expect(langOfCommand('bat --plain src/Cart.cs')).toBe('cs')
  expect(langOfCommand('git show HEAD')).toBe('diff')
  expect(langOfLine('panic: runtime error')).toBe('go')
  expect(langOfLine('WITH x AS (SELECT 1)')).toBe('sql')
  expect(langOfLine('plain output')).toBeUndefined()
  const spans = (line: string, lang: Parameters<typeof codeSpans>[1]) => codeSpans(line, lang).map((c) => `${c.tone}:${line.slice(c.index, c.index + c.length)}`)
  expect(spans('fn main() { let n = 3; }', 'rust')).toEqual(['kw:fn', 'kw:let', 'num:3'])
  expect(spans('echo "$HOME" # c', 'sh')).toEqual(['str:"$HOME"', 'comment:# c'])
  expect(spans('-  return Foo.bar', 'diff')).toEqual(['del:-', 'kw:return', 'type:Foo'])
})

test('a long code line is scanned fast', () => {
  const line = 'let s = "a\\"b" + 0x1F; '.repeat(300)
  const t0 = performance.now()
  codeSpans(line, 'ts')
  codeSpans("'".repeat(6000), 'py')
  expect(performance.now() - t0).toBeLessThan(50)
})

test('JSON and SQL need more than their first character or word', () => {
  for (const l of ['[1/4] Resolving packages...', '[0] npm run dev exited', '[2024-05-01 12:00:03] boot', '[==========] 3 tests ran.', 'DELETE /api/cart/42 204', 'UPDATE available: 1.2.3', 'WITH 3 warnings'])
    expect(langOfLine(l)).toBeUndefined()
  expect(langOfLine('{"level":30,"msg":"up"}')).toBe('json')
  expect(langOfLine('UPDATE users SET a = 1')).toBe('sql')
  expect(langOfCommand('cat a.ts | less')).toBe('ts')
  expect(langOfCommand('cat a.ts b.py')).toBe('ts')
  expect(langOfCommand('head -n 20 main.go')).toBe('go')
})
