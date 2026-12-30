/**
 * Path guard for `run_command` arguments.
 *
 * A command's arguments are strings, and which of them the program will open is its own business.
 * So this module over-approximates: every argument (and every value attached to an option) that
 * could name a file is resolved the way the operating system would resolve it, then compared with
 * the protected credential locations. Three answers are possible:
 *
 *   - refuse: the argument reaches a protected location, or cannot be resolved at all;
 *   - ask:    the argument reaches a real location outside the workspace, or a `.env` file inside
 *             it. The caller must get a fresh one-time human decision, whatever the mode or saved
 *             rules say;
 *   - pass:   nothing here objects. This is not a statement that the command is safe.
 *
 * It is a guard on what the arguments say, not a sandbox: a program can still build a path itself.
 */

import { lstatSync, readdirSync, readlinkSync, realpathSync, statSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { contains, isSecretsFile, type BoundaryContext } from "./security.ts"

export type CommandPathVerdict =
  | { readonly ok: true; readonly hostApprovalReason?: string }
  | { readonly ok: false; readonly reason: string }

const WINDOWS = process.platform === "win32"
const MAX_CANDIDATES_PER_ARGUMENT = 256
const MAX_SCANNED_ENTRIES = 50_000
const MAX_LINK_DEPTH = 40

/** Standard streams and the null device carry no host data. */
const INERT_DEVICES = new Set(["/dev/null", "/dev/stdin", "/dev/stdout", "/dev/stderr"])

/** A process's environment, memory and open files. Bashwink's own hold the provider key. */
const PROCESS_SECRETS =
  /^\/proc\/(?:self|thread-self|\d+)\/(?:task\/\d+\/)?(?:environ|mem|auxv|(?:fd|map_files|root|cwd)(?:\/.*)?)$/
const PROCESS_TREE = /^\/proc(?:\/(?:self|thread-self|\d+)(?:\/task(?:\/\d+)?)?)?$/

function realpath(target: string): string {
  // The native call expands 8.3 short names, which the JavaScript one returns as written.
  return WINDOWS ? realpathSync.native(target) : realpathSync(target)
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code
}

function lexists(target: string): boolean {
  try {
    lstatSync(target)
    return true
  } catch {
    return false
  }
}

/** Resolve the deepest existing ancestor and re-join the rest. */
function canonical(target: string): string {
  let probe = path.resolve(target)
  const tail: string[] = []
  for (;;) {
    try {
      return path.join(realpath(probe), ...tail)
    } catch (error) {
      if (errorCode(error) === "ELOOP") throw error
      const parent = path.dirname(probe)
      if (parent === probe) return path.join(probe, ...tail)
      tail.unshift(path.basename(probe))
      probe = parent
    }
  }
}

/**
 * Resolve a POSIX path segment by segment, as the kernel does. `path.resolve` collapses
 * `link/../x` before looking at the disk; the kernel follows `link` first.
 */
function walk(base: string, input: string, depth = 0): string {
  if (depth > MAX_LINK_DEPTH) throw Object.assign(new Error("too many links"), { code: "ELOOP" })
  let current = path.isAbsolute(input) ? "/" : base
  for (const part of input.split("/")) {
    if (part === "" || part === ".") continue
    if (part === "..") {
      current = path.dirname(current)
      continue
    }
    const next = path.join(current, part)
    let isLink = false
    try {
      isLink = lstatSync(next).isSymbolicLink()
    } catch {
      // Missing, unreadable or not a name the system accepts: keep the spelling.
    }
    if (!isLink) {
      current = next
      continue
    }
    try {
      current = realpath(next)
    } catch (error) {
      if (errorCode(error) === "ELOOP") throw error
      current = walk(current, readlinkSync(next), depth + 1)
    }
  }
  return current
}

/**
 * Rewrite a Windows argument to the path the system would open, or `undefined` to refuse it.
 *
 * Handles the alternate spellings that name the same file: `name:stream`, trailing dots and
 * spaces, and the `/c/...` form that Git for Windows tools accept. Device namespaces (`\\?\`) and
 * network shares, including `\\localhost\c$`, are refused because they hide the drive path.
 * Exported for tests, which cannot depend on the host platform.
 */
export function windowsArgumentPath(input: string): string | undefined {
  let text = input.replaceAll("/", "\\")
  if (/^(?:\\\\[.?]|\\\?\?)\\/.test(text) || /^\\{2,}[^\\\s]+\\+[^\\]/.test(text)) return undefined
  const mounted = /^\\(?:cygdrive\\|mnt\\)?([a-z])(?:\\(.*))?$/i.exec(text)
  if (mounted) text = `${mounted[1]!.toUpperCase()}:\\${mounted[2] ?? ""}`
  const drive = /^[a-z]:/i.exec(text)?.[0] ?? ""
  const parts = text.slice(drive.length).split(":")[0]!.split("\\")
  // `.. ` may or may not mean the parent folder, depending on the program.
  if (parts.some((part) => /^\.[. ]* [. ]*$/.test(part))) return undefined
  return (
    drive +
    parts
      .map((part) => (part === "." || part === ".." ? part : part.replace(/[ .]+$/, "")))
      .join("\\")
  )
}

const NETWORK_URL =
  /(?:^|[^a-z0-9+.-])(?:https?|wss?|ftps?|sftp|ssh|git(?:\+[a-z]+)?|[a-z]*sql|postgres|mongodb(?:\+srv)?|rediss?|amqps?|tcp|udp)$/i

/**
 * What the text after a colon names on Windows, given the text before it. `http://host/x` is a
 * network address and not the share `//host/x`. In program text such as `open("C:\\dir\\file")` the
 * doubled backslash belongs to the drive path, so the drive letter is put back. The letter in
 * `-o:\\host\share` is an option and stays off. Exported for tests.
 */
export function windowsColonTail(before: string, tail: string): string | undefined {
  if (NETWORK_URL.test(before) && /^\/\/[^\\/]/.test(tail)) return undefined
  const drive = /(?:^|[^a-z0-9/-])([a-z])$/i.exec(before)?.[1]
  return drive === undefined ? tail : `${drive}:${tail}`
}

/** Every spelling inside one argument that could name a file. */
function pathCandidates(arg: string, cwd: string): string[] {
  const separator = WINDOWS ? /[\\/]/ : /\//
  const rooted = WINDOWS
    ? /^(?:[\\/]|[a-z]:|~(?:[\\/]|$)|\.\.?[\\/]|file:\/)/i
    : /^(?:\/|~(?:\/|$)|\.\.?\/|file:\/)/i
  const found = new Set<string>()
  const consider = (text: string): void => {
    if (text === "") return
    if (rooted.test(text) || separator.test(text) || lexists(path.resolve(cwd, text))) {
      found.add(text)
    }
  }
  consider(arg)
  if (WINDOWS && arg.includes(":")) consider(arg.split(":")[0]!)
  // A value glued to a short option or to a cluster of them: `-f/path`, `-rnf/path`.
  if (/^-[^-]/.test(arg)) {
    for (let i = 2; i < Math.min(arg.length, 14) && /[a-z0-9]/i.test(arg[i - 1]!); i += 1) {
      consider(arg.slice(i))
    }
  }
  // `--file=/path`, `if=/path`, `list:/path`, `@/path`.
  const firstEquals = arg.indexOf("=")
  if (firstEquals > 0) consider(arg.slice(firstEquals + 1))
  for (const match of arg.matchAll(/[=:,@]/g)) {
    let tail: string | undefined = arg.slice(match.index + 1)
    if (!rooted.test(tail)) continue
    if (WINDOWS && match[0] === ":") tail = windowsColonTail(arg.slice(0, match.index), tail)
    if (tail === undefined) continue
    found.add(tail)
    found.add(/^(?:[a-z]:)?[^=:,@]*/i.exec(tail)![0])
    if (found.size > MAX_CANDIDATES_PER_ARGUMENT) break
  }
  return [...found]
}

interface FileIdentity {
  readonly dev: bigint
  readonly ino: bigint
}

/** Device and file number: equal for every spelling of one file, whatever the case or alias. */
function identityOf(target: string): FileIdentity | undefined {
  try {
    const stat = statSync(target, { bigint: true })
    return stat.ino === 0n ? undefined : { dev: stat.dev, ino: stat.ino }
  } catch {
    return undefined
  }
}

function* selfAndAncestors(target: string): Generator<string> {
  let current = target
  for (;;) {
    yield current
    const parent = path.dirname(current)
    if (parent === current) return
    current = parent
  }
}

interface ProtectedRoot {
  readonly path: string
  readonly exists: boolean
  readonly identity?: FileIdentity
  readonly ancestors: readonly FileIdentity[]
}

function protectedRoot(root: string): ProtectedRoot {
  const resolved = canonical(root)
  const identity = identityOf(resolved)
  const ancestors: FileIdentity[] = []
  for (const parent of selfAndAncestors(path.dirname(resolved))) {
    const id = identityOf(parent)
    if (id) ancestors.push(id)
  }
  return {
    path: resolved,
    exists: lexists(resolved),
    ...(identity ? { identity } : {}),
    ancestors,
  }
}

function sameFile(a: FileIdentity, b: FileIdentity): boolean {
  return a.dev === b.dev && a.ino === b.ino
}

/** The root that is `target` or contains it. */
function rootAround(roots: readonly ProtectedRoot[], target: string): ProtectedRoot | undefined {
  const byPath = roots.find((root) => contains(root.path, target))
  if (byPath) return byPath
  for (const current of selfAndAncestors(target)) {
    const id = identityOf(current)
    const match = id && roots.find((root) => root.identity && sameFile(root.identity, id))
    if (match) return match
  }
  return undefined
}

/** An existing root that lies somewhere below the folder `target`. */
function rootBelow(roots: readonly ProtectedRoot[], target: string): ProtectedRoot | undefined {
  const id = identityOf(target)
  return roots.find(
    (root) =>
      root.exists &&
      (contains(target, root.path) ||
        (id !== undefined && root.ancestors.some((ancestor) => sameFile(ancestor, id)))),
  )
}

interface TreeRead {
  /** The program opens the files below a folder it is given. */
  readonly recursive: boolean
  /** It also follows links that it meets below that folder. */
  readonly followsLinks: boolean
  /** With no folder named, it starts from the working directory. */
  readonly defaultsToCwd: boolean
}

function treeRead(program: string, args: readonly string[]): TreeRead {
  const short = (letters: string): boolean =>
    args.some((a) => /^-[^-]/.test(a) && [...letters].some((letter) => a.includes(letter)))
  // GNU tools accept any unambiguous prefix of a long option.
  const long = (name: string, least: number): boolean =>
    args.some((a) => {
      const flag = a.split("=")[0]!
      return flag.length >= least && name.startsWith(flag)
    })
  const none = { recursive: false, followsLinks: false, defaultsToCwd: false }
  switch (program) {
    case "grep":
    case "egrep":
    case "fgrep":
    case "zgrep": {
      const dereference = short("R") || long("--dereference-recursive", 5)
      return {
        recursive:
          dereference || short("r") || long("--recursive", 5) || args.join(" ").includes("recurse"),
        followsLinks: dereference,
        defaultsToCwd: true,
      }
    }
    case "rg":
    case "ag":
    case "ack":
      return {
        recursive: true,
        followsLinks: short("L") || long("--follow", 4),
        defaultsToCwd: true,
      }
    case "find":
      return {
        recursive: args.some((a) => /^-(?:exec|ok)/.test(a)),
        followsLinks: args.includes("-L") || args.includes("-follow"),
        defaultsToCwd: true,
      }
    case "diff":
      return { ...none, recursive: short("r") || long("--recursive", 5), followsLinks: true }
    case "cp":
    case "scp":
    case "zip":
      return {
        ...none,
        recursive: short("rRa") || long("--recursive", 5) || long("--archive", 4),
        followsLinks: program === "zip" || short("LH") || long("--dereference", 5),
      }
    case "tar":
    case "rsync":
      return {
        ...none,
        recursive: true,
        followsLinks: short("hL") || long("--dereference", 5) || long("--copy-links", 7),
      }
    case "git":
      return { ...none, recursive: args.some((a) => a.startsWith("--no-ind")), followsLinks: false }
    default:
      return none
  }
}

export function inspectCommandPaths(input: {
  readonly boundary: BoundaryContext
  readonly cwd: string
  readonly homeDir: string
  /** Program name without folder or Windows extension, in lower case. */
  readonly program: string
  readonly args: readonly string[]
}): CommandPathVerdict {
  const { boundary, cwd, homeDir, program, args } = input
  const workspace = WINDOWS ? canonical(boundary.workspace) : boundary.workspace
  const credentials = boundary.forbiddenReadRoots.map(protectedRoot)
  const fenced = [
    ...boundary.forbiddenWriteRoots,
    ...(boundary.scopePolicy?.forbiddenPaths ?? []),
  ].map(canonical)
  const reader = treeRead(program, args)
  let hostApprovalReason: string | undefined
  const ask = (target: string): void => {
    hostApprovalReason ??= `Command targets a path outside the workspace (${target}) and requires one-time approval.`
  }

  const judge = (label: string, target: string): string | undefined => {
    if (rootAround(credentials, target)) {
      return `Command argument '${label}' targets protected configuration/credential path ${target}.`
    }
    if (PROCESS_SECRETS.test(target)) {
      return `Command argument '${label}' exposes a running process's environment, memory or open files (${target}).`
    }
    if (fenced.some((root) => contains(root, target))) {
      return `ScopeFence: command argument '${label}' targets forbidden path ${target}.`
    }
    if (reader.recursive) {
      const inside = rootBelow(credentials, target)
      if (inside || PROCESS_TREE.test(target)) {
        return `Command would read everything under ${target}, which includes the protected ${inside ? `path ${inside.path}` : "process environments"}. Point it at a narrower folder.`
      }
    }
    if (isSecretsFile(target) && lexists(target)) {
      hostApprovalReason ??= `Command names ${path.basename(target)}, which normally holds secrets, and requires one-time approval.`
    }
    if (contains(workspace, target) || INERT_DEVICES.has(target)) return undefined
    // `/api/users` is a route or a search pattern far more often than a file. When not even its
    // first folder exists there is nothing to read, so it is not worth a question.
    const root = path.parse(target).root
    const existing = [...selfAndAncestors(target)].find(lexists) ?? root
    if (existing !== root || target === root) ask(target)
    return undefined
  }

  const folders: string[] = []
  const operands = new Set<string>()
  // The first word given to `grep` or `rg` is the pattern, even if a folder has that name.
  let words = program === "find" ? 1 : 0
  for (const arg of args) {
    const isWord = !arg.startsWith("-")
    const candidates = pathCandidates(arg, cwd)
    if (candidates.length > MAX_CANDIDATES_PER_ARGUMENT) ask("too many paths to check")
    for (const candidate of candidates.slice(0, MAX_CANDIDATES_PER_ARGUMENT)) {
      let targets: readonly string[]
      try {
        let text = candidate
        if (/^file:\//i.test(candidate)) {
          decodeURIComponent(candidate) // runtimes differ on whether the next line rejects `%`
          text = fileURLToPath(candidate)
        }
        if (text === "~") text = homeDir
        else if (/^~[\\/]/.test(text)) text = path.join(homeDir, text.slice(2))
        if (WINDOWS) {
          const windows = windowsArgumentPath(text)
          if (windows === undefined) {
            return {
              ok: false,
              reason: `Command argument '${arg}' uses an unsupported Windows path form.`,
            }
          }
          targets = [canonical(path.resolve(cwd, windows))]
        } else {
          const spelled = path.resolve(cwd, text)
          if (INERT_DEVICES.has(spelled)) continue
          // The spelling itself only matters under `/proc`, where links such as `self/cwd` mean
          // something else once the command runs.
          targets = PROCESS_SECRETS.test(spelled)
            ? [spelled]
            : [...new Set([walk(cwd, text), canonical(spelled)])]
        }
      } catch {
        return { ok: false, reason: "Could not resolve a command path safely." }
      }
      for (const target of targets) {
        const refusal = judge(arg, target)
        if (refusal) return { ok: false, reason: refusal }
        if (isDirectory(target)) {
          folders.push(target)
          if (isWord && words > 0) operands.add(target)
        }
      }
    }
    if (isWord) words += 1
  }

  if (reader.recursive && reader.defaultsToCwd) {
    // `grep -r KEY` reads the working directory without naming it. Whether a named folder is the
    // one that will be searched depends on each option's grammar, so a named folder only turns
    // the refusal into a question.
    const inside = rootBelow(credentials, cwd)
    if (inside && operands.size === 0) {
      return {
        ok: false,
        reason: `Command would read everything under ${cwd}, which includes the protected path ${inside.path}. Point it at a narrower folder.`,
      }
    }
    if (inside) {
      hostApprovalReason ??= `The working directory holds the protected path ${inside.path}; a recursive read here requires one-time approval.`
    }
    if (operands.size === 0) folders.push(cwd)
  }
  if (reader.recursive && reader.followsLinks) {
    const refusal = scanLinks(folders, workspace, judge, () => ask("folder too large to check"))
    if (refusal) return { ok: false, reason: refusal }
  }
  return { ok: true, ...(hostApprovalReason === undefined ? {} : { hostApprovalReason }) }
}

function isDirectory(target: string): boolean {
  try {
    return statSync(target).isDirectory()
  } catch {
    return false
  }
}

/** Judge every link that a link-following recursive read would step through. */
function scanLinks(
  folders: readonly string[],
  workspace: string,
  judge: (label: string, target: string) => string | undefined,
  onTooLarge: () => void,
): string | undefined {
  const queue = folders.filter((folder) => contains(workspace, folder))
  const seen = new Set(queue)
  let entries = 0
  for (let folder = queue.pop(); folder !== undefined; folder = queue.pop()) {
    let children
    try {
      children = readdirSync(folder, { withFileTypes: true })
    } catch {
      continue
    }
    entries += children.length
    if (entries > MAX_SCANNED_ENTRIES) {
      onTooLarge()
      return undefined
    }
    for (const child of children) {
      let target = path.join(folder, child.name)
      if (child.isSymbolicLink()) {
        try {
          const spelled = path.resolve(folder, readlinkSync(target))
          target = PROCESS_SECRETS.test(spelled) ? spelled : canonical(target)
        } catch {
          continue
        }
        const refusal = judge(path.join(folder, child.name), target)
        if (refusal) return refusal
      } else if (!child.isDirectory()) continue
      if (!seen.has(target) && contains(workspace, target) && isDirectory(target)) {
        seen.add(target)
        queue.push(target)
      }
    }
  }
  return undefined
}
