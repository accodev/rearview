// The $.state contract of rearview: what the stream draws from. A hot reload keeps $.state and drops
// module variables, so each task's file offset and the log live here.

export type RearviewStatus = 'running' | 'done' | 'failed' | 'killed'

export type RearviewTask = {
  /** `bash:<id>` for a background shell, `fg:<tool_use_id>` for a foreground Bash call, `agent:<id>` for a subagent. */
  key: string
  /** `bash`, or the subagent's type. */
  kind: string
  /** The source tag in the stream: `dev` for `npm run dev`, or the subagent's type. */
  tag: string
  /** The shell's command (its task ID when unknown), or the subagent's description. */
  label: string
  /** The source's colour slot, 0 to 9. */
  color: number
  startedAt: number
  status: RearviewStatus
  /** When it finished; it leaves the legend 30 s later. */
  endedAt?: number
  /** The exit code the notification names, when it names one. */
  exit?: number
  /** A shell's output file, as the start line names it. */
  path?: string
  /** Bytes of the output file read so far. */
  seen?: number
  /** A subagent's tool_use_ids already in the log, the newest 80. */
  tools?: string[]
  /** The output file could not be read; its warning row is in the log. */
  isGone?: boolean
  /** The line still being written. */
  partial: string
}

/** One row of the stream, in the order rearview read it. */
export type RearviewEntry = {
  /** When rearview read the line. */
  at: number
  /** The task's key. */
  source: string
  /** The source's tag and colour slot. */
  tag: string
  color: number
  kind: 'line' | 'tool' | 'end'
  text: string
}

declare module 'claude-code' {
  interface PluginState {
    rearview: { tasks: Shaped<RearviewTask[]>; log: Shaped<RearviewEntry[]>; foreground: Shaped<string[] | null>; isOn: Shaped<boolean> }
  }
}
