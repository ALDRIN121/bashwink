import { createHash } from "node:crypto"
import { lstatSync, readdirSync, readFileSync } from "node:fs"
import path from "node:path"

export interface WorkspaceDigest {
  readonly digest?: string
  readonly reason?: string
}

/** Hash a bounded workspace tree. Incomplete observations cannot establish freshness. */
export function captureWorkspaceTreeDigest(
  workspace: string,
  options: {
    readonly maxFiles?: number
    readonly maxBytes?: number
    readonly maxElapsedMs?: number
  } = {},
): WorkspaceDigest {
  const maxFiles = options.maxFiles ?? 20_000
  const maxBytes = options.maxBytes ?? 64 * 1024 * 1024
  const deadline = Date.now() + (options.maxElapsedMs ?? 5_000)
  const entries: Array<[string, string]> = []
  const queue = [workspace]
  let bytes = 0
  let count = 0
  try {
    while (queue.length) {
      if (Date.now() > deadline) return { reason: "tree scan timed out" }
      const dir = queue.pop()!
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (dir === workspace && entry.name === ".git") continue
        if (++count > maxFiles) return { reason: "tree entry limit exceeded" }
        const full = path.join(dir, entry.name)
        const relative = path.relative(workspace, full).split(path.sep).join("/")
        const before = lstatSync(full)
        if (before.isSymbolicLink()) return { reason: `symbolic link: ${relative}` }
        if (before.isDirectory()) {
          entries.push([relative, "directory"])
          queue.push(full)
        } else if (before.isFile()) {
          bytes += before.size
          if (bytes > maxBytes) return { reason: "tree byte limit exceeded" }
          const content = readFileSync(full)
          const after = lstatSync(full)
          if (
            !after.isFile() ||
            before.ino !== after.ino ||
            before.size !== after.size ||
            before.mtimeMs !== after.mtimeMs ||
            before.ctimeMs !== after.ctimeMs ||
            content.length !== before.size
          ) {
            return { reason: `file changed during scan: ${relative}` }
          }
          entries.push([relative, createHash("sha256").update(content).digest("hex")])
        } else return { reason: `unsupported file: ${relative}` }
      }
    }
    entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return { digest: createHash("sha256").update(JSON.stringify(entries)).digest("hex") }
  } catch {
    return { reason: "tree scan failed" }
  }
}
