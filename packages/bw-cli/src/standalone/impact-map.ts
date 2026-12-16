/**
 * ImpactMap (BW-069): a minimal dependency/test graph for a changed-file set.
 *
 * Given the workspace files and their import edges (extracted statically from
 * relative import/require specifiers — no execution, no network), the map
 * reports, for each changed file: its direct dependents (reverse dependencies),
 * the tests that transitively depend on it, and an explicit uncertainty list
 * (files whose imports could not be resolved statically: dynamic imports,
 * aliases, generated entry points). Uncertainty is stated, never hidden:
 * impacted-test lists are lower bounds when the uncertainty list is non-empty.
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import path from "node:path"

export interface ImpactEntry {
  readonly file: string
  readonly dependents: readonly string[]
  readonly impactedTests: readonly string[]
}

export interface ImpactMapReport {
  readonly changed: readonly string[]
  readonly entries: readonly ImpactEntry[]
  readonly uncertainFiles: readonly string[]
  readonly note: string
}

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next"])

/** Report paths are POSIX-style on every platform (forward slashes). */
function toPosix(rel: string): string {
  return path.sep === "\\" ? rel.split(path.sep).join("/") : rel
}

function listSourceFiles(root: string): string[] {
  const out: string[] = []
  const walk = (dir: string): void => {
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch {
      return
    }
    for (const name of entries) {
      if (SKIP_DIRS.has(name)) continue
      const full = path.join(dir, name)
      let st
      try {
        st = statSync(full)
      } catch {
        continue
      }
      if (st.isDirectory()) walk(full)
      else if (/\.[cm]?[jt]sx?$/.test(name)) out.push(toPosix(path.relative(root, full)))
    }
  }
  walk(root)
  return out.sort()
}

function resolveSpecifier(root: string, fromFile: string, spec: string): string | undefined {
  if (!spec.startsWith(".")) return undefined
  const base = path.resolve(root, path.dirname(fromFile), spec)
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    `${base}.mjs`,
    `${base}.cjs`,
    path.join(base, "index.ts"),
    path.join(base, "index.js"),
  ]
  // ESM-style "./util.js" commonly denotes the TypeScript source "./util.ts".
  if (base.endsWith(".js")) candidates.push(base.slice(0, -3) + ".ts")
  if (base.endsWith(".mjs")) candidates.push(base.slice(0, -4) + ".ts")
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return toPosix(path.relative(root, candidate))
    }
  }
  return undefined
}

const IMPORT_PATTERNS: readonly RegExp[] = [
  /(?:import|export)\s+(?:[^'"\n]*?\s+from\s+)?["']([^"']+)["']/g,
  /require\(\s*["']([^"']+)["']\s*\)/g,
  /import\(\s*["']([^"']+)["']\s*\)/g,
]

export function buildImpactMap(root: string, changedFiles: readonly string[]): ImpactMapReport {
  // Caller-supplied paths normalize the same way as scanned ones.
  const changedList = changedFiles.map((c) => toPosix(c))
  const files = listSourceFiles(root)
  const fileSet = new Set(files)
  const edges = new Map<string, Set<string>>() // file -> its dependencies
  const uncertain = new Set<string>()

  for (const file of files) {
    let text: string
    try {
      text = readFileSync(path.join(root, file), "utf8")
    } catch {
      uncertain.add(file)
      continue
    }
    const deps = new Set<string>()
    // Dynamic import with a non-literal argument cannot be resolved statically.
    if (/import\(\s*[^"'\s]/.test(text) || /import\(\s*["'][^"']*["']\s*\+/.test(text)) {
      uncertain.add(file)
    }
    for (const pattern of IMPORT_PATTERNS) {
      for (const match of text.matchAll(pattern)) {
        const spec = match[1]!
        const resolved = resolveSpecifier(root, file, spec)
        if (resolved !== undefined) {
          if (fileSet.has(resolved)) deps.add(resolved)
        } else if (spec.startsWith(".")) {
          // Relative specifier we could not resolve statically (alias, glob,
          // dynamic): name the uncertainty instead of dropping the edge silently.
          uncertain.add(file)
        }
      }
    }
    edges.set(file, deps)
  }

  const isTest = (f: string): boolean => /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(f)

  // Reverse adjacency built once (T11): dependency -> its direct dependents in
  // stable sorted order. Each traversal is then linear in vertices plus edges
  // instead of rescanning every edge for every visited node.
  const reverse = new Map<string, string[]>()
  for (const file of files) {
    const deps = edges.get(file)
    if (deps === undefined) continue
    for (const dep of deps) {
      const list = reverse.get(dep)
      if (list === undefined) reverse.set(dep, [file])
      else list.push(file)
    }
  }
  for (const list of reverse.values()) list.sort()

  const entries: ImpactEntry[] = []
  for (const changed of changedList) {
    // Reverse-reachable set: everything that transitively depends on `changed`.
    const dependents = new Set<string>()
    const queue: string[] = [changed]
    const seen = new Set<string>([changed])
    while (queue.length > 0) {
      const current = queue.pop()!
      for (const dependent of reverse.get(current) ?? []) {
        if (seen.has(dependent)) continue
        seen.add(dependent)
        dependents.add(dependent)
        queue.push(dependent)
      }
    }
    entries.push({
      file: changed,
      dependents: [...dependents].sort(),
      impactedTests: [...dependents].filter(isTest).sort(),
    })
  }

  const uncertainFiles = [...uncertain].sort()
  return {
    changed: [...changedList],
    entries,
    uncertainFiles,
    note:
      uncertainFiles.length > 0
        ? `Uncertain (unresolved dynamic/aliased imports): ${uncertainFiles.join(", ")}. Impacted-test lists are lower bounds.`
        : "All relative imports resolved statically; impacted-test lists are lower bounds (path aliases and generated entry points are not visible to this static scan).",
  }
}
