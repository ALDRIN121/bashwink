// Throwaway probe for #121: on an Intel Mac, does a timed-out command's detached child escape,
// or is it only killed late? Prints RESULT lines.
import { spawnSync } from "node:child_process"
import { existsSync, readFileSync, realpathSync } from "node:fs"
import path from "node:path"
import {
  createProbeScratch,
  nativeCommandBackend,
  probeNativeBackend,
} from "../../packages/bw-cli/src/standalone/native-backend.ts"
const cfg = {
  version: 1,
  endpointType: "local",
  baseURL: "http://127.0.0.1:8080/v1",
  model: "fixture",
  credential: { kind: "env", variable: "BW_TEST_KEY" },
  updatedAt: new Date().toISOString(),
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const ms = (list) => list.map((n) => Math.round(n)).join(",")
for (const args of [["-axo", "pid,ppid,lstart,command"], ["eww", "-axo", "pid,ppid,lstart,command"]]) {
  const t = []
  let rows = 0
  for (let i = 0; i < 12; i++) {
    const s = performance.now()
    rows = spawnSync("ps", args, { encoding: "utf8" }).stdout.split("\n").length
    t.push(performance.now() - s)
  }
  console.log(`RESULT ps ${args[0]} rows=${rows} ms=${ms(t)}`)
}
async function scenario(delay, overlap, round) {
  const scratch = createProbeScratch("bw-probe-")
  const evidence = await probeNativeBackend({ ...scratch, runtimePath: process.execPath })
  const make = (timeoutMs) =>
    nativeCommandBackend(cfg, { evidence, policyPath: evidence.policyPath, timeoutMs })
  const dir = realpathSync(scratch.scratchDir)
  const up = path.join(dir, "up.txt")
  const late = path.join(dir, "late.txt")
  const w = (f) => `require('node:fs').writeFileSync(${JSON.stringify(f)},String(Date.now()))`
  const inner = `${w(up)};setTimeout(()=>{${w(late)}},${delay})`
  const a = `const {spawn}=require('node:child_process');spawn(process.execPath,['-e',${JSON.stringify(inner)}],{stdio:'ignore',detached:true});setTimeout(()=>{},30000)`
  const run = async (backend, script) =>
    await (
      await backend.prepare({
        command: "node",
        resolvedExecutable: process.execPath,
        args: ["-e", script],
        cwd: scratch.workDir,
        isWindowsCmdShim: false,
      })
    ).execute()
  const t0 = Date.now()
  let endA = 0
  let err = ""
  const pa = run(make(400), a)
    .catch((e) => (err = String(e.message)))
    .finally(() => (endA = Date.now() - t0))
  const pb = overlap ? run(make(15_000), "setTimeout(()=>{},900)").catch(() => {}) : undefined
  await pa
  const lateAtEnd = existsSync(late)
  await pb
  await sleep(delay + 1500)
  const at = (f) => (existsSync(f) ? Number(readFileSync(f, "utf8")) - t0 : "never")
  console.log(
    `RESULT delay=${delay} overlap=${overlap} round=${round} child-up=${at(up)} A-done=${endA} late=${at(late)} late-before-A-done=${lateAtEnd} err=${err}`,
  )
  scratch.dispose()
}
for (const overlap of [true, false])
  for (const delay of [1200, 6000])
    for (let r = 1; r <= 5; r++) await scenario(delay, overlap, r)
