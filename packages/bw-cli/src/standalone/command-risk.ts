/**
 * What a command's own words say about its risk (BW-094).
 *
 * Every list here names what is known to be harmless. A git subcommand, an option or an argument
 * that is not listed is treated as unknown, because git accepts abbreviations, aliases and options
 * that write files or start programs, and a denylist has to name all of them.
 */

import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { contains, physicalPath } from "./security.ts"

export type CommandRisk = "low" | "medium" | "high"

const words = (text: string): ReadonlySet<string> => new Set(text.trim().split(/\s+/))

/** Read-only git commands without any option that writes a file or starts a program. */
const GIT_PLUMBING = words(`
  check-ignore count-objects describe for-each-ref ls-files ls-tree merge-base name-rev rev-parse
  show-ref version`)

/** Options that only choose or shape what the diff and log family prints. */
const GIT_REVIEW_OPTIONS = words(`
  abbrev abbrev-commit after all all-match anchored ancestry-path author author-date-order before
  binary branches cached cherry cherry-mark cherry-pick color color-moved color-words committer
  compact-summary cumulative date date-order decorate diff-algorithm diff-filter dirstat
  exit-code find-copies find-copies-harder find-object find-renames first-parent fixed-strings
  follow format full-history full-index function-context glob graph grep histogram
  ignore-all-space ignore-blank-lines ignore-cr-at-eol ignore-matching-lines ignore-space-at-eol
  ignore-space-change ignore-submodules indent-heuristic inter-hunk-context invert-grep
  left-right line-porcelain line-prefix max-count merge-base merges min-parents max-parents
  minimal name-only name-status no-abbrev no-abbrev-commit no-color no-color-moved no-decorate
  no-ext-diff no-indent-heuristic no-mailmap no-merges no-notes no-patch no-prefix no-renames
  no-textconv no-walk not notes numstat oneline patch patch-with-raw patch-with-stat patience
  perl-regexp pickaxe-all pickaxe-regex porcelain pretty quiet raw regexp-ignore-case relative
  remotes reverse root shortstat show-pulls show-stats simplify-by-decoration since skip source
  staged stat submodule summary tags text topo-order unified until use-mailmap walk-reflogs
  word-diff word-diff-regex`)
const GIT_REVIEW_SHORT =
  /^-(?:\d+|[abcefghilmnpqrstuvwzDEFPRW]+|n\d+|U\d+|[BCGILMSUX].*)$|^-[SGLCMnlI]$/
const GIT_REVIEW = words("blame diff log rev-list shortlog show whatchanged")

const GIT_STATUS_OPTIONS = words(`
  ahead-behind branch column find-renames ignore-submodules ignored long no-ahead-behind no-column
  no-renames porcelain renames short show-stash untracked-files verbose`)
const GIT_STATUS_SHORT = /^-(?:[sbvz]+|u\w*)$/

const GIT_GREP_OPTIONS = words(`
  after-context all-match and basic-regexp before-context break cached color column context count
  exclude-standard extended-regexp files-with-matches files-without-match fixed-strings full-name
  function-context heading ignore-case invert-match line-number max-count max-depth name-only
  no-color no-exclude-standard no-recursive not null only-matching or perl-regexp quiet
  recurse-submodules recursive show-function text threads untracked word-regexp`)
const GIT_GREP_SHORT = /^-(?:\d+|[aIivwhHlLcnozqrEGPFpW]+(?:e.*)?|e.*|f|[ABCm]\d*)$/

/** `git branch` and `git tag` list or change, depending on their options. */
const GIT_REF_LIST_OPTIONS = words(`
  abbrev all color column contains format ignore-case list merged no-abbrev no-color no-column
  no-contains no-merged points-at remotes show-current sort verbose`)
const GIT_REF_LIST_SHORT = /^-(?:[ailrv]+|n\d*)$/
const GIT_REF_LIST_MODE = /^(?:-l|-n\d*|--(?:list|(?:no-)?(?:contains|merged)|points-at)(?:=.*)?)$/

const GIT_GLOBAL_OPTIONS = words(
  "--no-pager --no-optional-locks --literal-pathspecs --no-replace-objects -P",
)

/** Every option is on the list. Also checked after `--`, which can be another option's value. */
function onlyOptions(
  args: readonly string[],
  long: ReadonlySet<string>,
  short: RegExp = /^$/,
): boolean {
  return args.every((arg) => {
    if (!arg.startsWith("-") || arg === "-" || arg === "--") return true
    return arg.startsWith("--") ? long.has(arg.slice(2).split("=")[0]!) : short.test(arg)
  })
}

/** Split `git -C dir --no-pager sub args`; `undefined` when a global option is not a plain one. */
function splitGit(
  argv: readonly string[],
): { readonly folders: string[]; readonly sub: string; readonly rest: string[] } | undefined {
  const folders: string[] = []
  let i = 0
  for (; i < argv.length && argv[i]!.startsWith("-"); i += 1) {
    if (argv[i] === "-C" && argv[i + 1] !== undefined) {
      folders.push(argv[i + 1]!)
      i += 1
    } else if (argv[i] === "--version") {
      return { folders, sub: "version", rest: [] }
    } else if (!GIT_GLOBAL_OPTIONS.has(argv[i]!)) return undefined
  }
  // Compared as written: git looks up `STATUS` as an alias, not as `status`.
  return { folders, sub: argv[i] ?? "", rest: argv.slice(i + 1) }
}

export function gitRisk(argv: readonly string[]): CommandRisk {
  const git = splitGit(argv)
  if (!git) return "high"
  const { sub, rest } = git
  const first = rest[0] ?? ""
  if (GIT_PLUMBING.has(sub)) return "low"
  if (GIT_REVIEW.has(sub)) {
    return onlyOptions(rest, GIT_REVIEW_OPTIONS, GIT_REVIEW_SHORT) ? "low" : "high"
  }
  switch (sub) {
    case "status":
      return onlyOptions(rest, GIT_STATUS_OPTIONS, GIT_STATUS_SHORT) ? "low" : "high"
    case "grep":
      return onlyOptions(rest, GIT_GREP_OPTIONS, GIT_GREP_SHORT) ? "low" : "high"
    case "cat-file":
      return onlyOptions(rest, new Set(), /^-[ptse]$/) ? "low" : "high"
    case "branch":
    case "tag": {
      const names = rest.some((arg) => !arg.startsWith("-"))
      if (onlyOptions(rest, GIT_REF_LIST_OPTIONS, GIT_REF_LIST_SHORT)) {
        if (!names || rest.some((arg) => GIT_REF_LIST_MODE.test(arg))) return "low"
        return rest.some((arg) => arg.startsWith("-")) ? "high" : "medium"
      }
      return sub === "tag" && onlyOptions(rest, words("annotate message"), /^-(?:a|m|am)$/)
        ? "medium"
        : "high"
    }
    case "remote":
      return /^(?:|-v|--verbose|get-url [^\s-]\S*)$/.test(rest.join(" ")) ? "low" : "high"
    case "worktree":
      return first === "list" ? "low" : "high"
    case "reflog":
      return !rest.some((arg) => ["expire", "delete", "drop", "write"].includes(arg)) &&
        onlyOptions(rest, GIT_REVIEW_OPTIONS, GIT_REVIEW_SHORT)
        ? "low"
        : "high"
    case "stash":
      if (first === "list" || first === "show") {
        return onlyOptions(rest, GIT_REVIEW_OPTIONS, GIT_REVIEW_SHORT) ? "low" : "high"
      }
      return (first.startsWith("-") || ["", "push", "save", "apply", "pop"].includes(first)) &&
        onlyOptions(
          rest,
          words("include-untracked index keep-index message quiet staged"),
          /^-[ukmqS]+$/,
        )
        ? "medium"
        : "high"
    case "add":
      return onlyOptions(rest, words("all update intent-to-add verbose dry-run"), /^-[AuNvn]+$/)
        ? "medium"
        : "high"
    case "fetch":
    case "pull": {
      // A remote by name only: a URL such as `ext::sh -c ...` names a program to run.
      const names = rest.filter((arg) => !arg.startsWith("-"))
      return onlyOptions(
        rest,
        words("all ff-only no-tags prune quiet tags verbose"),
        /^-[apqtv]+$/,
      ) && names.every((name) => /^[\w][\w./-]*$/.test(name))
        ? "medium"
        : "high"
    }
    case "config":
      return /^(?:get|list|--get(?:-all)?|--list|-l)(?: [\w.-]+)?$/.test(rest.join(" "))
        ? "medium"
        : "high"
    case "mv":
      return onlyOptions(rest, words("verbose dry-run"), /^-[kvn]+$/) ? "medium" : "high"
    default:
      return "high"
  }
}

/**
 * True when git would take its configuration from a repository that lives inside the workspace
 * files. That configuration can name programs that even `git status` starts, and unlike the
 * workspace's own `.git` it can arrive with a clone or be written by an ordinary edit.
 */
export function usesEmbeddedRepository(
  workspace: string,
  cwd: string,
  argv: readonly string[],
): boolean {
  const git = splitGit(argv)
  if (!git) return false // already high risk
  let folder: string
  try {
    folder = physicalPath(git.folders.reduce((from, to) => path.resolve(from, to), cwd))
  } catch {
    return true
  }
  for (; contains(workspace, folder); folder = path.dirname(folder)) {
    const dotGit = path.join(folder, ".git")
    if (existsSync(dotGit)) {
      if (folder === workspace) return false
      // A submodule or worktree points into the workspace's own `.git`, which edits cannot touch.
      try {
        const target = /^gitdir: (.+?)\s*$/.exec(readFileSync(dotGit, "utf8"))?.[1]
        const own = physicalPath(path.join(workspace, ".git"))
        return !target || !contains(own, physicalPath(path.resolve(folder, target)))
      } catch {
        return true
      }
    }
    if (["HEAD", "objects", "refs"].every((name) => existsSync(path.join(folder, name)))) {
      return true
    }
    if (folder === path.dirname(folder)) return false
  }
  return false
}

/** One binary behind many names: its first argument picks the program, so the name proves nothing. */
const MULTI_CALL = /^(?:busybox|toybox|coreutils|uutils)/

/**
 * The name that policy may judge a program by, or its full path when the name proves nothing:
 * a script in the workspace called `cat`, or any program that is not the one on PATH.
 */
export function policyExecutable(input: {
  readonly command: string
  readonly canonical: string
  /** What PATH gives for the same bare name. */
  readonly onPath: string | undefined
  readonly workspace: string
  readonly cwd: string
  readonly args: readonly string[]
}): string {
  const same = (candidate: string | undefined): boolean => {
    if (candidate === undefined) return false
    try {
      return path.relative(physicalPath(candidate), input.canonical) === ""
    } catch {
      return false
    }
  }
  const name = path.basename(input.command)
  const isGit = /^git(?:\.exe)?$/i.test(name)
  const vouched =
    (same(input.onPath) || same(process.execPath)) &&
    !contains(input.workspace, input.canonical) &&
    !MULTI_CALL.test(path.basename(input.canonical)) &&
    !(isGit && usesEmbeddedRepository(input.workspace, input.cwd, input.args))
  return vouched ? name : input.canonical
}

/** Options of the interpreters whose value is the next word. */
const INTERPRETER_VALUE = /^(?:-[rCWX]|--(?:require|import|loader|experimental-loader|conditions))$/

/** Program text on the command line: `node -p`, `python3 -Sc`, `deno eval`. */
export function hasInlineCode(program: string, argv: readonly string[]): boolean {
  if (program === "deno") return argv[0] === "eval"
  if (program === "bun" && argv[0] === "exec") return true
  const pattern = /^python3?$/.test(program)
    ? /^-[A-Za-z]*c/
    : /^(?:node|bun)$/.test(program)
      ? /^-[a-z]*[pe]$|^--(?:eval|print)/
      : undefined
  if (!pattern) return false
  // Only the interpreter's own options: `node server.js -p 3000` passes `-p` to the script.
  for (let i = 0; i < argv.length && argv[i]!.startsWith("-"); i += 1) {
    if (pattern.test(argv[i]!)) return true
    if (INTERPRETER_VALUE.test(argv[i]!)) i += 1
  }
  return false
}

/** Options of the read-only programs that start another program or write a file. */
export function readerHasEffects(program: string, argv: readonly string[]): boolean {
  if (program === "rg") return argv.some((a) => /^--(?:pre|hostname-bin)(?:=|$)/.test(a))
  if (program === "file") return argv.some((a) => /^-[A-Za-z]*C|^--comp/.test(a))
  return false
}

const CHECK_SCRIPTS = words("check lint test typecheck")
const CHECK_OPTION =
  /^(?:-(?:[vqxs]+|race|short|count=\d+|timeout=\w+)|--(?:all|all-features|bail|ci|color|coverage|lib|no-color|quiet|release|run|runInBand|silent|test|test-concurrency=\d+|test-only|test-reporter=(?:dot|spec|tap)|test-timeout=\d+|verbose|workspace))$/
/** `./...`, `tests/unit`, `src/app.test.ts`, `test_app.py`. */
const CHECK_TARGET =
  /^(?:\.\/)?(?:[\w@.-]+\/)*(?:\.\.\.|(?:tests?|specs?|__tests__)(?:\/[\w@./-]*)?|[\w@.-]*[._-](?:test|spec)\.\w+|test_\w+\.py)$/i

/**
 * A plain run of the project's own tests or checks: `npm test`, `go test ./...`. On a tree that
 * nobody has changed, this is what auto mode calls a safe check. Options and targets outside the
 * lists (`go test -exec ./x`, `node --test build.js`) make it an ordinary command again.
 */
export function isPlainCheck(program: string, argv: readonly string[]): boolean {
  const [first = "", second = ""] = argv
  let rest: readonly string[] | undefined
  if (["npm", "pnpm", "yarn"].includes(program)) {
    if (first === "test") rest = argv.slice(1)
    else if (first === "run" && CHECK_SCRIPTS.has(second)) rest = argv.slice(2)
  } else if (program === "node") {
    if (first === "--test") rest = argv.slice(1)
  } else if (program === "bun" || program === "mvn" || program === "gradle") {
    if (first === "test") rest = argv.slice(1)
  } else if (program === "go") {
    if (first === "test" || first === "vet") rest = argv.slice(1)
  } else if (program === "cargo") {
    if (["test", "check", "clippy"].includes(first)) rest = argv.slice(1)
  } else if (program === "python" || program === "python3") {
    if (first === "-m" && (second === "pytest" || second === "unittest")) rest = argv.slice(2)
  } else if (/^(?:ava|jest|mocha|py\.?test|tap|vitest)$/.test(program)) {
    rest = first === "run" ? argv.slice(1) : argv
  }
  return (
    rest !== undefined &&
    rest.every((arg) =>
      arg.startsWith("-")
        ? CHECK_OPTION.test(arg)
        : CHECK_TARGET.test(arg) && !arg.split("/").includes(".."),
    )
  )
}
