#!/usr/bin/env node
/**
 * Verify the standalone package's third-party notices against the PACKAGED bytes.
 *
 * Usage: node scripts/standalone/verify-notices.mjs [--package <pkg root>]
 * Default package root: build/standalone/package (staged by build.mjs).
 *
 * Checks:
 *  1. package.json declares no npm runtime dependencies.
 *  2. Every package-local path referenced by THIRD_PARTY_NOTICES.txt exists in
 *     the package and is non-empty (licenses/opencode.LICENSE,
 *     semantic/APACHE-2.0.txt, semantic/ONNXRUNTIME-LICENSE.txt,
 *     semantic/ONNXRUNTIME-THIRD-PARTY.txt).
 *  3. The semantic assets the notice says are bundled are present and
 *     non-empty (model, tokenizer, wasm runtime) — no references to absent files.
 *  4. Prints sha256 for the notice and license files so a report can quote them.
 *
 * Exit 0 = notices consistent with packaged bytes, 1 = inconsistency, 2 = env.
 */
import { createHash } from "node:crypto"
import { existsSync, readFileSync, statSync } from "node:fs"
import path from "node:path"

const argIdx = process.argv.indexOf("--package")
const pkgRoot =
  argIdx >= 0
    ? path.resolve(process.argv[argIdx + 1] ?? "")
    : path.resolve(import.meta.dirname, "../../build/standalone/package")

const fail = (msg) => {
  console.error(`FAIL: ${msg}`)
  process.exitCode = 1
}

if (!existsSync(pkgRoot)) {
  console.error(`ENV: package root not found: ${pkgRoot}`)
  process.exit(2)
}

const pkg = JSON.parse(readFileSync(path.join(pkgRoot, "package.json"), "utf8"))
if (pkg.dependencies && Object.keys(pkg.dependencies).length > 0) {
  fail(`package.json declares runtime dependencies: ${Object.keys(pkg.dependencies).join(", ")}`)
}

const noticesRel = "THIRD_PARTY_NOTICES.txt"
const noticesPath = path.join(pkgRoot, noticesRel)
if (!existsSync(noticesPath)) {
  console.error(`ENV: ${noticesRel} not found under ${pkgRoot}`)
  process.exit(2)
}
const notices = readFileSync(noticesPath, "utf8")

// Package-local references named in the notice text.
const referenced = new Set()
for (const match of notices.matchAll(/[A-Za-z0-9_][A-Za-z0-9_./-]*\.(?:txt|LICENSE|md)\b/g)) {
  const token = match[0]
  if (token.includes("/")) referenced.add(token)
}

const required = [
  "licenses/opencode.LICENSE",
  "semantic/APACHE-2.0.txt",
  "semantic/ONNXRUNTIME-LICENSE.txt",
  "semantic/ONNXRUNTIME-THIRD-PARTY.txt",
]
for (const rel of required) {
  if (!referenced.has(rel)) fail(`${noticesRel} no longer references required notice ${rel}`)
}

// Semantic assets the notice states are bundled.
const bundledAssets = [
  "semantic/model.onnx",
  "semantic/tokenizer.json",
  "semantic/ort-wasm-simd-threaded.wasm",
  "semantic/ort-wasm-simd-threaded.mjs",
]

const checkNonEmpty = (rel) => {
  const abs = path.join(pkgRoot, rel)
  if (!existsSync(abs)) {
    fail(`missing packaged file: ${rel}`)
    return
  }
  if (statSync(abs).size === 0) fail(`empty packaged file: ${rel}`)
}
for (const rel of referenced) checkNonEmpty(rel)
for (const rel of bundledAssets) checkNonEmpty(rel)

const sha256 = (rel) => createHash("sha256").update(readFileSync(path.join(pkgRoot, rel))).digest("hex")

if (process.exitCode === undefined || process.exitCode === 0) {
  const quoted = [noticesRel, ...required].map((rel) => `${sha256(rel)}  ${rel}`)
  console.log(`Notices verified against packaged bytes (${pkg.name}@${pkg.version}, root ${pkgRoot})`)
  console.log(`  runtime dependencies: ${Object.keys(pkg.dependencies ?? {}).length}`)
  console.log(`  referenced notice/license files checked: ${referenced.size}`)
  console.log(`  bundled semantic assets checked: ${bundledAssets.length}`)
  for (const line of quoted) console.log(`  ${line}`)
  console.log("PASS: standalone notices consistent with packaged bytes")
} else {
  process.exit(1)
}
