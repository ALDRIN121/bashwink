/** A backend reports its actual execution boundary. Local execution has host-user access. */
import { executePreparedCommand, type CommandRunResult, type PreparedCommand } from "./tools.ts"
import type { StandaloneConfig } from "./types.ts"

export interface BackendCapabilities {
  readonly mode: string
  readonly workspace: "direct" | "staged"
  readonly filesystemIsolation: boolean
  readonly networkIsolation: boolean
  readonly processIsolation: boolean
}

export interface PreparedExecution<Result> {
  execute(): Promise<Result>
  sync(): void | Promise<void>
  cancel(): void | Promise<void>
  dispose(): void | Promise<void>
}

export interface ExecutionBackend<Request, Result> {
  readonly capabilities: BackendCapabilities
  /** Preparation must not launch the workload or mutate its workspace. */
  prepare(request: Request): PreparedExecution<Result> | Promise<PreparedExecution<Result>>
}

export type BackendResult<Result> =
  | { readonly outcome: "completed"; readonly value: Result; readonly backend: BackendCapabilities }
  | {
      readonly outcome: "cancelled" | "timed_out"
      readonly value?: Result
      readonly backend: BackendCapabilities
      readonly detail?: string
    }
  | {
      readonly outcome: "denied" | "failed" | "cleanup_failed"
      readonly backend: BackendCapabilities
      readonly detail?: string
      readonly value?: Result
    }

/** Authorize before preparation. Interrupted work must finish cancellation before disposal. */
export async function runWithBackend<Request, Result>(
  backend: ExecutionBackend<Request, Result>,
  request: Request,
  options: {
    readonly authorize: () => boolean | Promise<boolean>
    readonly timeoutMs: number
    readonly signal?: AbortSignal
  },
): Promise<BackendResult<Result>> {
  const status = (
    outcome: Exclude<BackendResult<Result>["outcome"], "completed">,
    detail?: string,
  ): BackendResult<Result> => ({
    outcome,
    backend: backend.capabilities,
    ...(detail === undefined ? {} : { detail }),
  })
  if (options.signal?.aborted) return status("cancelled")
  if (
    !Number.isSafeInteger(options.timeoutMs) ||
    options.timeoutMs < 1 ||
    options.timeoutMs > 2_147_483_647
  )
    return status("failed", "Invalid timeout")
  try {
    if (!(await options.authorize())) return status("denied")
  } catch (error) {
    return status("denied", error instanceof Error ? error.message : String(error))
  }
  if (options.signal?.aborted) return status("cancelled")
  let prepared: PreparedExecution<Result>
  try {
    prepared = await backend.prepare(request)
  } catch (error) {
    return status("failed", error instanceof Error ? error.message : String(error))
  }
  let result: BackendResult<Result> = status("cancelled")
  let timer: ReturnType<typeof setTimeout> | undefined
  let interrupt: ((reason: "cancelled" | "timed_out") => void) | undefined
  const interrupted = new Promise<"cancelled" | "timed_out">((resolve) => {
    interrupt = resolve
  })
  const abort = () => interrupt?.("cancelled")
  options.signal?.addEventListener("abort", abort, { once: true })
  try {
    if (!options.signal?.aborted) {
      timer = setTimeout(() => interrupt?.("timed_out"), options.timeoutMs)
      const execution = Promise.resolve().then(() => prepared.execute())
      const settled = execution.then((value) => ({ type: "completed" as const, value }))
      const winner = await Promise.race([settled, interrupted.then((reason) => ({ type: reason }))])
      if (winner.type === "completed") {
        await prepared.sync()
        result = { outcome: "completed", value: winner.value, backend: backend.capabilities }
      } else {
        let observed: Result | undefined
        let observedResult = false
        try {
          await prepared.cancel()
        } finally {
          try {
            observed = await execution
            observedResult = true
          } catch {
            // The interrupt outcome remains authoritative if execution fails while stopping.
          }
        }
        result = {
          outcome: winner.type,
          backend: backend.capabilities,
          ...(observedResult ? { value: observed as Result } : {}),
        }
      }
    }
  } catch (error) {
    result = status("failed", error instanceof Error ? error.message : String(error))
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    options.signal?.removeEventListener("abort", abort)
  }
  try {
    await prepared.dispose()
  } catch (error) {
    return {
      outcome: "cleanup_failed",
      backend: backend.capabilities,
      detail: error instanceof Error ? error.message : String(error),
      ...("value" in result && result.value !== undefined ? { value: result.value } : {}),
    }
  }
  return result
}

/** Existing host command executor exposed through the lifecycle without claiming isolation. */
export function localCommandBackend(
  config: StandaloneConfig,
  options: { readonly baseEnv?: NodeJS.ProcessEnv; readonly activeSecret?: string } = {},
): ExecutionBackend<PreparedCommand, CommandRunResult> {
  return {
    capabilities: {
      mode: "local",
      workspace: "direct",
      filesystemIsolation: false,
      networkIsolation: false,
      processIsolation: false,
    },
    prepare(request) {
      const controller = new AbortController()
      let running: Promise<CommandRunResult> | undefined
      return {
        execute() {
          if (running) throw new Error("Prepared command already executed")
          running = executePreparedCommand(request, config, {
            timeoutMs: 2_147_483_647,
            signal: controller.signal,
            ...options,
          })
          return running
        },
        sync() {},
        async cancel() {
          controller.abort()
          await running?.catch(() => undefined)
        },
        async dispose() {
          controller.abort()
          await running?.catch(() => undefined)
        },
      }
    },
  }
}
