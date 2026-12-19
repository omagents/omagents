import { PassThrough } from "node:stream"

/**
 * Deterministic per-job supervisor for offline lifecycle evaluations.
 *
 * It implements the same handle contract as the real Pi supervisor client
 * (`stdout`/`stderr` streams, `cancel`, `settle`, `disconnect`, `dispose`) so the
 * real runner settlement state machine is exercised without a child process,
 * a model, or a network.
 */
export function createFakeSupervisor() {
  const starts = []
  return {
    starts,
    capabilities: { group: true, direct: false, supported: true },
    start(options = {}) {
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      const entry = {
        options,
        stdout,
        stderr,
        cancelCalls: [],
        cancelResult: { status: "accepted" },
        cancellationSupported: true,
        disconnected: false,
        disposed: false,
        settled: 0,
        spawn(pid = 222) {
          options.onSpawn?.({ pid })
        },
        spawnError(error) {
          options.onSpawnError?.(error)
        },
        supervisorError(error) {
          options.onSupervisorError?.(error)
        },
        deadman(reason) {
          options.onDeadman?.(reason)
        },
        exit(code = 0, signal = null) {
          options.onExit?.({ code, signal })
        },
        supervisorExit(code = 0, signal = null) {
          options.onSupervisorExit?.({ code, signal, expected: true })
        },
        writeStdout(value) {
          stdout.write(value)
        },
        writeStderr(value) {
          stderr.write(value)
        },
        closeStdout() {
          stdout.end()
        },
        closeStderr() {
          stderr.end()
        },
        close() {
          stdout.end()
          stderr.end()
        },
        destroy() {
          stdout.destroy()
          stderr.destroy()
        },
      }
      const handle = {
        stdout,
        stderr,
        get cancellationSupported() {
          return entry.cancellationSupported
        },
        cancel() {
          entry.cancelCalls.push(Date.now())
          return Promise.resolve(entry.cancelResult)
        },
        async settle() {
          entry.settled += 1
          return { status: "clean" }
        },
        disconnect() {
          entry.disconnected = true
        },
        dispose() {
          entry.disposed = true
        },
      }
      entry.handle = handle
      starts.push(entry)
      return handle
    },
  }
}
