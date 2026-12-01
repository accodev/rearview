// The $.state contract of rearview: what the pane draws from. A hot reload keeps $.state and drops
// module variables, so each task's tail and file offset live here.

export type RearviewStatus = 'running' | 'done' | 'failed' | 'killed'

export type RearviewTask = {
  /** `bash:<id>` for a background shell, `agent:<id>` for a subagent. */
  key: string
  /** `bash`, or the subagent's type. */
  kind: string
  /** The shell's task ID, or the subagent's description. */
  label: string
  startedAt: number
  status: RearviewStatus
  /** When it finished; it leaves the pane 30 s later. */
  endedAt?: number
  /** The exit code the notification names, when it names one. */
  exit?: number
  /** A shell's output file, as the start line names it. */
  path?: string
  /** Bytes of the output file read so far. */
  seen?: number
  /** The last complete lines. */
  lines: string[]
  /** The line still being written. */
  partial: string
}

declare module 'claude-code' {
  interface PluginState {
    rearview: { tasks: Shaped<RearviewTask[]> }
  }
}
