/** A tiny process-local mutation queue with no ownership or persistence role. */
export function createProfileMutationQueue() {
  let tail = Promise.resolve()
  return {
    run(operation) {
      const next = tail.then(operation, operation)
      tail = next.catch(() => {})
      return next
    },
    runSyncWhenIdle(operation) {
      return operation()
    },
  }
}
