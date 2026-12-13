// Syntax colours for code lines in task output. A source's language comes from its command (the file
// `cat src/a.ts` prints, `git diff`), else each line's shape (a Python traceback line, a C# stack
// frame, a Go panic, a JSON or SQL line). Lines of no language get none. No Pi, Node or DOM imports.

export type Lang = 'ts' | 'py' | 'cs' | 'go' | 'rust' | 'java' | 'sql' | 'json' | 'sh' | 'diff'
export type CodeTone = 'kw' | 'str' | 'num' | 'type' | 'comment' | 'add' | 'del'
export type CodeSpan = { index: number; length: number; tone: CodeTone; bold?: boolean }

const EXT: Record<string, Lang> = {
  ts: 'ts', tsx: 'ts', mts: 'ts', cts: 'ts', js: 'ts', jsx: 'ts', mjs: 'ts', cjs: 'ts',
  py: 'py', cs: 'cs', go: 'go', rs: 'rust', java: 'java', sql: 'sql', json: 'json',
  sh: 'sh', bash: 'sh', zsh: 'sh', diff: 'diff', patch: 'diff',
}

export function langOfPath(path: string): Lang | undefined {
  const m = /\.([A-Za-z0-9]+)$/.exec(path.trim())
  return m ? EXT[m[1]!.toLowerCase()] : undefined
}

// `cat src/a.ts`, `head -n 20 a.py`, `bat x.go`: the file's language. `git diff`, `git show`: diff.
// The command is the last of a chain, as sourceTag reads it; a pipe's first command prints the file
// (`cat a.ts | less`). Of several files the first names the language.
export function langOfCommand(command: string): Lang | undefined {
  const words = command.split('|')[0]!.trim().split(/\s+/)
  if (words[0] === 'git' && (words[1] === 'diff' || words[1] === 'show')) return 'diff'
  if (!/^(?:cat|head|tail|bat|batcat|less|more)$/.test(words[0] ?? '')) return undefined
  const file = words.slice(1).find((x, i, all) => !x.startsWith('-') && !/^\d+$/.test(x) && !(/^(?:head|tail)$/.test(words[0]!) && /^-[nc]$/.test(all[i - 1] ?? '')))
  return file ? langOfPath(file.replace(/^["']|["']$/g, '')) : undefined
}

// Each test reads one line alone: a dev server's one JSON line does not make its next lines JSON.
export function langOfLine(line: string): Lang | undefined {
  if (/^\s*File "[^"]+", line \d+/.test(line)) return 'py'
  // Three separate tests: one regex with `.*` and `.+` between them backtracks quadratically.
  if (/^\s+at [\w.<>`[\]]+\(/.test(line) && line.includes(') in ') && /:line \d/.test(line)) return 'cs'
  if (/^(?:panic: |goroutine \d+ \[)/.test(line)) return 'go'
  // A log prefix (`[1/4]`, `[0]`, `[2024-05-01 …]`) also opens with `[`: JSON holds a quote and ends a value.
  if (/^\s*[{[]/.test(line) && line.includes('"') && /[}\],]\s*$/.test(line)) return 'json'
  // `DELETE /api/cart 204` and `WITH 3 warnings` open with a keyword too: SQL also names a clause.
  if (/^\s*(?:SELECT|INSERT|UPDATE|DELETE|WITH)\b/.test(line) && /\b(?:FROM|INTO|SET|AS)\b/.test(line)) return 'sql'
  return undefined
}

const words = (s: string) => new Set(s.split(' '))
const KEYWORDS: Record<Exclude<Lang, 'diff' | 'json'>, Set<string>> = {
  ts: words('const let var function return if else for while do switch case break continue import from export default class extends implements interface type enum async await new throw try catch finally typeof instanceof in of true false null undefined this'),
  py: words('def return if elif else for while import from class async await try except finally raise with as lambda pass in not and or is yield global True False None self assert'),
  cs: words('public private protected internal static void class struct interface new return if else for foreach while using namespace var async await throw try catch finally true false null string int bool readonly override'),
  go: words('func package import return if else for range go defer var const type struct interface nil true false map chan select switch case'),
  rust: words('fn let mut pub use mod impl struct enum match if else for while loop return true false self Self crate where trait async await'),
  java: words('public private protected static final void class interface extends implements new return if else for while import package throw throws try catch finally true false null int boolean'),
  sql: words('SELECT FROM WHERE INSERT INTO UPDATE SET DELETE WITH JOIN LEFT RIGHT INNER OUTER ON AND OR NOT NULL AS ORDER BY GROUP HAVING LIMIT VALUES CREATE TABLE DISTINCT IN IS'),
  sh: words('if then else elif fi for do done while case esac function return export local in'),
}
// Only languages that write comments with `//` or `#`; SQL's `--` is left alone.
const SLASH = new Set<Lang>(['ts', 'cs', 'go', 'rust', 'java'])
const HASH = new Set<Lang>(['py', 'sh'])
const QUOTES: Record<Lang, string> = { ts: `"'\``, py: `"'`, cs: '"', go: '"`', rust: '"', java: '"', sql: "'", json: '"', sh: `"'`, diff: `"'` }
const WORD = /[A-Za-z0-9_]/

// One left-to-right pass: strings, comments, keywords (bold), numbers, type names (a capitalised word
// before a space, `(`, `<` or `.`). A diff line marks its leading `+` or `-` and reads the rest as
// TypeScript-like code.
export function codeSpans(line: string, lang: Lang): CodeSpan[] {
  if (lang === 'diff') {
    const sign = line[0]
    if ((sign !== '+' && sign !== '-') || line.startsWith('+++') || line.startsWith('---')) return []
    return [{ index: 0, length: 1, tone: sign === '+' ? 'add' : 'del' }, ...codeSpans(line.slice(1), 'ts').map((s) => ({ ...s, index: s.index + 1 }))]
  }
  const out: CodeSpan[] = []
  const kw = lang === 'json' ? undefined : KEYWORDS[lang]
  const quotes = QUOTES[lang]
  let i = 0
  while (i < line.length) {
    const c = line[i]!
    if (quotes.includes(c)) {
      let j = i + 1
      while (j < line.length && line[j] !== c) j += line[j] === '\\' ? 2 : 1
      const end = Math.min(line.length, j + 1)
      out.push({ index: i, length: end - i, tone: 'str' })
      i = end
    } else if ((SLASH.has(lang) && c === '/' && line[i + 1] === '/') || (HASH.has(lang) && c === '#')) {
      out.push({ index: i, length: line.length - i, tone: 'comment' })
      break
    } else if (/[0-9]/.test(c) && !WORD.test(line[i - 1] ?? '')) {
      const m = /^(?:0x[0-9a-fA-F]+|\d+(?:\.\d+)?)/.exec(line.slice(i, i + 40))!
      if (!WORD.test(line[i + m[0].length] ?? '')) out.push({ index: i, length: m[0].length, tone: 'num' })
      i += m[0].length
    } else if (/[A-Za-z_]/.test(c)) {
      let j = i + 1
      while (j < line.length && WORD.test(line[j]!)) j++
      const word = line.slice(i, j)
      if (kw?.has(word)) out.push({ index: i, length: j - i, tone: 'kw', bold: true })
      else if (lang !== 'json' && /^[A-Z][A-Za-z0-9]+$/.test(word) && /^[\s(<.]/.test(line[j] ?? '')) out.push({ index: i, length: j - i, tone: 'type' })
      i = j
    } else i++
  }
  return out
}
