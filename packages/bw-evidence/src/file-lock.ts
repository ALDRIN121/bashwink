/**
 * Ownership-safe cross-process file lock (R4-002, round 5).
 *
 * Protocol:
 *  - Acquire: `open(O_CREAT|O_EXCL|O_WRONLY, 0600)`, then write
 *    `<pid>:<epoch-ms>:<random-token>\n` and fsync before publishing the token.
 *  - Recovery: a contender may take over ONLY a positively dead owner's lock
 *    (pid parsed from the token; `kill(pid, 0)` fails with ESRCH -- EPERM or
 *    any other error means alive-or-unknown and never grounds takeover).
 *    An empty/garbled token (holder crashed mid-initialization) becomes
 *    takeover-eligible only after a caller-supplied grace period measured
 *    from the lock file's mtime -- never before.
 *  - Takeover is by atomic rename-claim: `renameSync(lock, claim)` moves the
 *    observed dead file to a unique claim path and exactly one recoverer
 *    wins. The winner re-reads the claimed file; it deletes the claim ONLY
 *    if the claimed token still parses to a dead owner (ESRCH) or is the
 *    same garbled token it observed past grace. If the claimed file is in
 *    fact a live successor's lock (a successor acquired in the gap and we
 *    renamed THAT), the winner restores it with `linkSync(claim, lock)` --
 *    hard-linking the same inode back, which fails loudly if the slot is
 *    already occupied and can never replace a successor's ownership.
 *    The pre-rename re-read (content must still equal the observed token)
 *    makes that race require a successor to acquire AND write its token
 *    inside the read->rename syscall gap, and the post-claim check +
 *    link-restore bounds the damage to a momentary unlink of the path
 *    (the inode and its exclusion survive; no contender can have acquired
 *    the successor's identity in between because the successor's token
 *    was never deleted, only momentarily unlinked and re-linked).
 *  - Release: unlink ONLY if the current content still starts with our
 *    token (ownership-safe; a successor's lock is never deleted).
 *  - Every retry path is bounded by one deadline; read failures are counted
 *    as attempts against it, never as infinite retries.
 *
 * Deliberately dependency-free (node: builtins only) so bw-evidence keeps
 * its no-dependency posture; bw-cli imports it for the run ledger and the
 * board store so all three locks share one audited primitive.
 */

import { randomBytes } from "node:crypto"
import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  linkSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs"

export interface FileLockOptions {
  /** Overall acquisition deadline in ms (default 10_000). */
  readonly timeoutMs?: number
  /**
   * Grace period after which an EMPTY/garbled lock token (holder crashed
   * between O_EXCL create and token write) may be claimed, measured from
   * the lock file's mtime (default 2_000). A parseable token for a live or
   * unknown owner is never claimed by age alone.
   */
  readonly garbledGraceMs?: number
}

export interface FileLockHandle {
  /** The exact token written into the lock file (ownership proof). */
  readonly token: string
  /** Release the lock (ownership-checked unlink). Idempotent. */
  release(): void
}

function pidOf(tokenText: string): number {
  return Number(tokenText.trim().split(":")[0])
}

/**
 * True when an `open(O_CREAT|O_EXCL)` failure means "another contender holds
 * the slot", not "lock path is unusable". Besides EEXIST, Windows returns
 * EPERM/EACCES/EBUSY when the lock path is in a create-vs-delete race with a
 * releasing holder (a POSIX open would report EEXIST there); those are
 * retried under the same deadline instead of aborting acquisition.
 */
export function isLockContentionError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "EEXIST" || isFileBusyError(error)
}

/** What Windows reports while another process holds the file. */
function isFileBusyError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return process.platform === "win32" && (code === "EPERM" || code === "EACCES" || code === "EBUSY")
}

/** True only on positively-confirmed death (ESRCH). EPERM = alive. */
export function lockOwnerConfirmedDead(tokenText: string): boolean {
  const pid = pidOf(tokenText)
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  if (pid === process.pid) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH"
  }
}

function parseableToken(tokenText: string): boolean {
  const pid = pidOf(tokenText)
  return Number.isSafeInteger(pid) && pid > 0
}

/**
 * Acquire the lock at `lockPath`, recovering a confirmed-dead owner's lock
 * (or a garbled lock past grace) via the atomic rename-claim protocol.
 * Throws on deadline expiry or a non-EEXIST open error.
 */
export function acquireFileLock(lockPath: string, options: FileLockOptions = {}): FileLockHandle {
  const timeoutMs = options.timeoutMs ?? 10_000
  const garbledGraceMs = options.garbledGraceMs ?? 2_000
  const deadline = Date.now() + timeoutMs
  const token = `${process.pid}:${Date.now()}:${randomBytes(9).toString("hex")}`
  const claimPath = `${lockPath}.claim-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`
  const sleepBuf = new Int32Array(new SharedArrayBuffer(4))
  let released = false

  const tryClaim = (observed: string): boolean => {
    // Re-read immediately before renaming: if the path no longer carries
    // the exact observed token, someone else recovered -- never rename a
    // live successor's lock.
    let stillObserved: string | null = null
    try {
      stillObserved = readFileSync(lockPath, "utf8")
    } catch {
      return false
    }
    if (stillObserved !== observed) return false
    try {
      renameSync(lockPath, claimPath)
    } catch {
      return false // a competing recoverer won the rename
    }
    try {
      const claimedText = readFileSync(claimPath, "utf8")
      const claimedDead =
        lockOwnerConfirmedDead(claimedText) ||
        (!parseableToken(claimedText) && claimedText === observed)
      if (claimedDead) {
        unlinkSync(claimPath)
      } else {
        // We renamed a live successor's lock by racing it: restore the
        // SAME inode with linkSync (fails if occupied -- never replaces
        // a successor's ownership).
        try {
          linkSync(claimPath, lockPath)
        } catch {
          /* slot taken by the successor; leave the claim file */
        }
      }
    } catch {
      /* claim vanished; retry */
    }
    return true
  }

  for (;;) {
    try {
      const fd = openSync(
        lockPath,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
        0o600,
      )
      try {
        writeSync(fd, `${token}\n`, null, "utf8")
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      return {
        token,
        release(): void {
          if (released) return
          released = true
          try {
            const current = readFileSync(lockPath, "utf8")
            if (current.startsWith(token)) unlinkSync(lockPath)
          } catch {
            /* already gone */
          }
        },
      }
    } catch (error) {
      if (!isLockContentionError(error)) throw error
      let observed: string | null = null
      try {
        observed = readFileSync(lockPath, "utf8")
      } catch {
        observed = null // vanished or unreadable: bounded retry below
      }
      if (observed !== null) {
        let eligible = lockOwnerConfirmedDead(observed)
        if (!eligible && !parseableToken(observed)) {
          // Garbled/incomplete initialization: eligible only past grace.
          try {
            eligible = Date.now() - statSync(lockPath).mtimeMs > garbledGraceMs
          } catch {
            eligible = false
          }
        }
        if (eligible && tryClaim(observed)) {
          // Recovered (or restored a successor): retry creation at once,
          // bounded by the same deadline.
          if (Date.now() > deadline) throw new Error(`file lock timeout: ${lockPath}`)
          continue
        }
      }
      if (Date.now() > deadline) throw new Error(`file lock timeout: ${lockPath}`)
      Atomics.wait(sleepBuf, 0, 0, 5)
    }
  }
}

/**
 * Replace `to` with `from` in one step. Windows refuses the rename with EPERM/EACCES/EBUSY while
 * any other process has `to` open, even only to read it, so those are retried until the deadline.
 * On other systems they are real permission errors and are thrown at once.
 */
export function replaceFileSync(
  from: string,
  to: string,
  options: {
    readonly timeoutMs?: number
    readonly rename?: (from: string, to: string) => void
    readonly isBusy?: (error: unknown) => boolean
  } = {},
): void {
  const rename = options.rename ?? renameSync
  const isBusy = options.isBusy ?? isFileBusyError
  const deadline = Date.now() + (options.timeoutMs ?? 2_000)
  const sleepBuf = new Int32Array(new SharedArrayBuffer(4))
  for (;;) {
    try {
      rename(from, to)
      return
    } catch (error) {
      if (!isBusy(error) || Date.now() > deadline) throw error
      Atomics.wait(sleepBuf, 0, 0, 5)
    }
  }
}

export function fileLockExists(lockPath: string): boolean {
  return existsSync(lockPath)
}
