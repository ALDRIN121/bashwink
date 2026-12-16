/**
 * T17: one owner for run finalization. A run's settlement (proof binding,
 * redaction, persistence, completion events) must run exactly once even if
 * cancellation or an error path asks to finish after a finish was already
 * requested. The first invocation owns the operation; every later caller gets
 * the same settled promise and can never trigger a second write.
 */
export interface FinalizationGuard<T> {
  /** Start finalization once and return the shared promise on later calls. */
  run(operation: () => Promise<T>): Promise<T>
  /** True once an operation has been admitted. */
  readonly started: boolean
  /** True once the shared promise fulfilled or rejected. */
  readonly settled: boolean
}

export function createFinalizationGuard<T>(): FinalizationGuard<T> {
  let promise: Promise<T> | undefined
  let settled = false
  return {
    run(operation) {
      if (promise === undefined) {
        promise = Promise.resolve().then(operation)
        promise.then(
          () => {
            settled = true
          },
          () => {
            settled = true
          },
        )
      }
      return promise
    },
    get started() {
      return promise !== undefined
    },
    get settled() {
      return settled
    },
  }
}
