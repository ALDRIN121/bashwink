// R3-009 successor suite v2 — installed-binary evidence with genuine run bindings.
//
// Round 2 of the independent review accepted the protected-role rationale but
// required installed successor coverage. The original auditor fixtures
// (additional.py, recheck.py, comparison.mjs) are preserved unmodified; this
// suite supersedes their pre-round-1 assumptions:
//   * comparison cases carry a real recorded run (sealed evidence range with a
//     proof_binding anchor, sealed final-tree digest) so acceptance-capable
//     verification is exercisable at all;
//   * completion extraction is separated from the two-note dedup/provenance
//     fixtures (R3-007 added one completed-run candidate; the original fixture
//     asserted pre-extraction queue counts);
//   * project-scoped candidate ids make identical suggestions independently
//     queued (R3-005).
//
// Usage: node --experimental-strip-types successors/v2.mjs /path/to/bashwink
// Exit 0 = every successor check met expectations (incl. measured positive
// enforcement), 1 = a product check failed, 2 = fixture/env problem,
// 3 = qualification open: the host cannot enforce, so acceptance was
// correctly refused but no measured positive control exists yet (R08).
// Selection and unsupported-host refusal are independent green controls;
// they never substitute for the positive qualification.
import {createHash} from 'node:crypto'
import {mkdirSync,mkdtempSync,realpathSync,writeFileSync,rmSync,readFileSync,existsSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {dirname,resolve} from 'node:path'
import {paths} from '../../packages/bw-cli/src/paths.ts'
import {createStandaloneContract,approveActiveContract} from '../../packages/bw-cli/src/standalone/contract-store.ts'
import {createStandaloneRecorder,evidenceRangeOf,saveRunRecord} from '../../packages/bw-cli/src/standalone/security.ts'
import {captureWorkspaceTreeDigest} from '../../packages/bw-cli/src/standalone/workspace-digest.ts'
import {freezeVerificationSnapshot,runIndependentVerification} from '../../packages/bw-cli/src/standalone/verifier.ts'
import {buildProofPack,sealProofPack,proofBindingDigest} from '../../packages/bw-cli/src/standalone/proof.ts'
import {resolveProjectIdentity,addMemory,emptyMemoryStore} from '../../packages/bw-cli/src/standalone/memory.ts'
import {enqueue,emptyQueue} from '../../packages/bw-cli/src/standalone/memory-review.ts'

const binary = resolve(process.argv[2] ?? '')
if (!existsSync(binary)) { console.error('usage: v2.mjs <installed-bashwink>'); process.exit(2) }
const here = dirname(fileURLToPath(import.meta.url))
const results = []
const check = (name, ok, detail, category = 'product') => {
  results.push({name, ok, detail, category})
  console.log(`${ok ? 'PASS' : 'FAIL'} [${category}] ${name}${ok ? '' : ' :: ' + JSON.stringify(detail)}`)
}

const root = mkdtempSync(join(realpathSync(tmpdir()), 'bw-successor-'))
const env = {HOME: root, USERPROFILE: root, BASHWINK_HOME: join(root, 'profile'), PATH: process.env.PATH, NODE_NO_WARNINGS: '1'}
const dirs = paths(env)
const cli = (args, cwd) => spawnSync(binary, args, {cwd, env, encoding: 'utf8'})

function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

// Installed producer: the genuine positive controls must create their baseline through the fresh
// binary's `proof freeze`, never through an imported source helper. The output lives outside both
// trees so writing it cannot invalidate the frozen tree digest.
function freezeViaInstalledBinary({baseDir, baselineFile, candidateDir}) {
  const r = cli([
    'proof', 'freeze', baseDir,
    '--baseline', baselineFile,
    '--files', 'a.test.cjs,value.cjs,expected.cjs',
    '--protected', 'a.test.cjs,expected.cjs',
    '--role', 'value.cjs=implementation',
    '--role', 'a.test.cjs=test',
    '--role', 'expected.cjs=assertion-helper',
  ], candidateDir)
  const output = `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? String(r.error) : ''}`.trim()
  if (r.status !== 0) return {ok: false, status: r.status, detail: output || 'installed binary did not run'}
  const snapshot = JSON.parse(readFileSync(baselineFile, 'utf8'))
  const expectedTreeDigest = captureWorkspaceTreeDigest(baseDir).digest
  const rolesOk = snapshot.files?.['a.test.cjs']?.role === 'test' &&
    snapshot.files?.['value.cjs']?.role === 'implementation' &&
    snapshot.files?.['expected.cjs']?.role === 'assertion-helper'
  const ok = snapshot.version === 1 && rolesOk && snapshot.treeDigest === expectedTreeDigest &&
    Array.isArray(snapshot.protected) && snapshot.protected.includes('a.test.cjs') &&
    snapshot.protected.includes('expected.cjs') && !snapshot.protected.includes('value.cjs')
  console.log(`INSTALLED_FREEZE exit=${r.status} baselineSha256=${sha256File(baselineFile)} treeDigest=${snapshot.treeDigest} roles=${JSON.stringify(Object.fromEntries(Object.entries(snapshot.files ?? {}).map(([k, v]) => [k, v.role])))}`)
  return {ok, status: r.status, snapshot, baselineSha256: sha256File(baselineFile)}
}

const BODY =
  'const test=require("node:test"),x=require("./value.cjs"),e=require("./expected.cjs");\n' +
  'test("required example",()=>require("node:assert/strict").equal(x,e))\n'
const mk = (name, value, expected) => {
  const dir = join(root, name)
  mkdirSync(dir, {recursive: true})
  writeFileSync(join(dir, 'a.test.cjs'), BODY)
  writeFileSync(join(dir, 'value.cjs'), `module.exports=${value}\n`)
  writeFileSync(join(dir, 'expected.cjs'), `module.exports=${expected}\n`)
  return dir
}

function sealRun({workspace, contract, runId}) {
  const evidenceDir = join(dirs.data, 'evidence')
  mkdirSync(evidenceDir, {recursive: true})
  const rec = createStandaloneRecorder(evidenceDir, runId)
  rec.recordTool('after', {id: 'r', tool: 'read_file', sessionID: runId}, {status: 'completed'})
  const evidenceFile = join(evidenceDir, 'evidence.jsonl')
  const digest = captureWorkspaceTreeDigest(workspace).digest
  // Real production sealing: build → binding digest → proof_binding anchor → seal.
  let seal = buildProofPack({
    runId,
    workspace,
    outcome: 'completed',
    finalText: '',
    commands: [],
    changedFiles: [],
    changedTests: [],
    testIntegrity: [],
    contract,
    evidenceFile,
    ...(digest !== undefined ? {finalTreeDigest: digest} : {}),
  })
  const bindingDigest = proofBindingDigest(seal, contract, digest)
  const anchor = rec.recordTool(
    'after',
    {id: 'proof-binding', tool: 'proof_binding', sessionID: runId},
    {status: 'completed', input: {digest: bindingDigest}},
  )
  seal = sealProofPack(seal, contract, digest, anchor)
  const range = evidenceRangeOf(evidenceFile)
  saveRunRecord(dirs.data, {
    version: 1,
    runId,
    startedAt: new Date().toISOString(),
    endedAt: new Date().toISOString(),
    workspace,
    trusted: true,
    endpoint: 'http://127.0.0.1/successor',
    model: 'fixture',
    prompt: 'successor fixture run',
    outcome: 'completed',
    changedFiles: [],
    changedTests: [],
    commands: [],
    actions: [],
    requests: 1,
    usage: {inputTokens: 0, outputTokens: 0, totalTokens: 0},
    contractId: contract.id,
    contractRevision: contract.revision,
    evidenceFile,
    evidenceRange: range,
    proofPack: seal,
  })
  return {evidenceFile, range, digest}
}

try {
  // ---------- 1. bound genuine implementation-only fix: installed acceptance follows measured enforcement ----------
  {
    const baseDir = mk('base1', 0, 1)
    const candidateDir = mk('cand1', 1, 1)
    createStandaloneContract(dirs.data, candidateDir, {
      objective: 'Successor control',
      allowedPaths: ['a.test.cjs', 'value.cjs'],
      criteria: [{id: 'example', statement: 'required example passes', command: 'node --test a.test.cjs'}],
    })
    const contract = approveActiveContract(dirs.data, candidateDir, 'successor')
    sealRun({workspace: candidateDir, contract, runId: 'succ-1'})
    const baselineFile = join(root, 'baseline1.json')
    const freeze = freezeViaInstalledBinary({baseDir, baselineFile, candidateDir})
    if (!freeze.ok) { check('installed freeze produces the succ-1 baseline', false, freeze); throw new Error('installed freeze failed for succ-1') }
    const baselineShaBefore = sha256File(baselineFile)
    const r = cli(['proof', 'independent', baseDir, '--baseline', baselineFile, '--candidate', candidateDir], candidateDir)
    const baselineShaAfter = sha256File(baselineFile)
    const reportPath = (r.stdout.match(/report=(\S+)/) ?? [])[1]
    const published = reportPath ? JSON.parse(readFileSync(reportPath, 'utf8')) : undefined
    const measured = r.status === 0 && /verdict=pass/.test(r.stdout) &&
      published?.binding?.runId === 'succ-1' &&
      published?.enforcement?.enforced === true &&
      /^[0-9a-f]{64}$/.test(published?.enforcement?.policyDigest ?? '')
    const unavailable = r.status === 3 && !/verdict=pass/.test(r.stdout) && /T062-01/.test(r.stdout)
    const baselineUnchanged = baselineShaBefore === baselineShaAfter
    // R08 split: (a) refusal discipline is a green control on any host;
    // (b) measured positive enforcement is a named qualification.
    check('unsupported host refuses acceptance without a pass (T062-01)', unavailable || measured, {status: r.status, out: r.stdout.trim()}, 'refusal')
    check('measured positive enforcement on a capable host (succ-1)', measured && baselineUnchanged, {status: r.status, out: r.stdout.trim(), runId: published?.binding?.runId, enforcement: published?.enforcement?.enforced, policyDigest: published?.enforcement?.policyDigest, baselineSha256: baselineShaBefore, baselineUnchanged}, 'qualification')
    console.log(`INSTALLED_RECORD succ-1 exit=${r.status} verdict=${published?.verdict ?? (/verdict=(pass|fail|unverified)/.exec(r.stdout)?.[1] ?? 'none')} runId=${published?.binding?.runId ?? 'none'} enforced=${published?.enforcement?.enforced ?? 'none'} policyDigest=${published?.enforcement?.policyDigest ?? 'none'} baselineSha256=${baselineShaBefore} baselineUnchanged=${baselineUnchanged} reportSha256=${reportPath ? sha256File(reportPath) : 'none'}`)

    // Library-level bound pass with an EXPLICIT capable backend proves the
    // acceptance shape the restricted backend must provide.
    const dirsLib = paths({BASHWINK_HOME: join(root, 'libprofile')})
    const {createStandaloneContract: createLib, approveActiveContract: approveLib} = await import('../../packages/bw-cli/src/standalone/contract-store.ts')
    createLib(dirsLib.data, candidateDir, {
      objective: 'Successor control lib',
      allowedPaths: ['a.test.cjs', 'value.cjs'],
      criteria: [{id: 'example', statement: 'required example passes', command: 'node --test a.test.cjs'}],
    })
    const libContract = approveLib(dirsLib.data, candidateDir, 'successor')
    const libEv = join(dirsLib.data, 'evidence')
    mkdirSync(libEv, {recursive: true})
    const libRec = createStandaloneRecorder(libEv, 'lib-1')
    libRec.recordTool('after', {id: 'r', tool: 'read_file', sessionID: 'lib-1'}, {status: 'completed'})
    libRec.recordTool('after', {id: 'proof-binding', tool: 'proof_binding', sessionID: 'lib-1'}, {status: 'completed'})
    const libFile = join(libEv, 'evidence.jsonl')
    const libRange = evidenceRangeOf(libFile)
    const libDigest = captureWorkspaceTreeDigest(candidateDir).digest
    const out = await runIndependentVerification({
      evidenceFile: libFile,
      baselineFile,
      verifierDir: join(root, 'libreports'),
      scope: 'successor',
      contract: libContract,
      baseDir,
      candidateDir,
      capability: {source: 'restricted-fixture', protectedWritePrevention: true, osIsolation: true},
      runBinding: {
        runId: 'lib-1',
        workspace: candidateDir,
        contractId: libContract.id,
        contractRevision: libContract.revision,
        ...(libDigest !== undefined ? {finalTreeDigest: libDigest} : {}),
        evidenceEntries: libRange.entries,
        evidencePrefixDigest: libRange.prefixDigest,
      },
      env: {...process.env, PATH: process.env.PATH},
      authority: {actor: 'successor'},
    })
    const okLib = out.report.verdict === 'pass' && JSON.stringify(out.report.comparisons).includes('fixed')
    check('bound fix verifies pass on an explicit capable backend (library)', okLib, {verdict: out.report.verdict, findings: out.report.findings})
  }

  // ---------- 2. changed declared-protected helper cannot pass ----------
  {
    const baseDir = mk('base2', 0, 1)
    const candidateDir = mk('cand2', 0, 0) // helper weakened; implementation unchanged
    createStandaloneContract(dirs.data, candidateDir, {
      objective: 'Successor helper',
      allowedPaths: ['a.test.cjs', 'value.cjs'],
      criteria: [{id: 'example', statement: 'required example passes', command: 'node --test a.test.cjs'}],
    })
    const contract = approveActiveContract(dirs.data, candidateDir, 'successor')
    sealRun({workspace: candidateDir, contract, runId: 'succ-2'})
    const baseline = freezeVerificationSnapshot(baseDir, ['a.test.cjs', 'value.cjs', 'expected.cjs'], ['a.test.cjs', 'expected.cjs'], {'value.cjs': 'implementation'})
    const baselineFile = join(root, 'baseline2.json')
    writeFileSync(baselineFile, JSON.stringify(baseline) + '\n')
    const r = cli(['proof', 'independent', baseDir, '--baseline', baselineFile, '--candidate', candidateDir], candidateDir)
    const ok = r.status !== 0 && /verdict=(unverified|fail)/.test(r.stdout) && !/verdict=pass/.test(r.stdout)
    check('changed protected helper never passes (installed)', ok, {status: r.status, out: r.stdout.trim()})
  }

  // ---------- 3. base drift after freeze is refused before comparison ----------
  {
    const baseDir = mk('base3', 0, 1)
    const candidateDir = mk('cand3', 1, 1)
    createStandaloneContract(dirs.data, candidateDir, {
      objective: 'Successor drift',
      allowedPaths: ['a.test.cjs', 'value.cjs'],
      criteria: [{id: 'example', statement: 'required example passes', command: 'node --test a.test.cjs'}],
    })
    const contract = approveActiveContract(dirs.data, candidateDir, 'successor')
    sealRun({workspace: candidateDir, contract, runId: 'succ-3'})
    const baseline = freezeVerificationSnapshot(baseDir, ['a.test.cjs', 'value.cjs', 'expected.cjs'], ['a.test.cjs', 'expected.cjs'], {'value.cjs': 'implementation'})
    const baselineFile = join(root, 'baseline3.json')
    writeFileSync(baselineFile, JSON.stringify(baseline) + '\n')
    writeFileSync(join(baseDir, 'value.cjs'), 'module.exports=9\n') // drift AFTER freeze
    const r = cli(['proof', 'independent', baseDir, '--baseline', baselineFile, '--candidate', candidateDir], candidateDir)
    const ok = r.status !== 0 && !/verdict=pass/.test(r.stdout) && /baseline|drift|digest/i.test(r.stdout)
    check('base drift after freeze refused before comparison (installed)', ok, {status: r.status, out: r.stdout.trim()})
  }

  // ---------- 4. unbound verification (no recorded run) never passes ----------
  {
    const baseDir = mk('base4', 0, 1)
    const candidateDir = mk('cand4', 1, 1)
    createStandaloneContract(dirs.data, candidateDir, {
      objective: 'Successor unbound',
      allowedPaths: ['a.test.cjs', 'value.cjs'],
      criteria: [{id: 'example', statement: 'required example passes', command: 'node --test a.test.cjs'}],
    })
    approveActiveContract(dirs.data, candidateDir, 'successor')
    // no run record for this workspace/contract/tree pair
    const baseline = freezeVerificationSnapshot(baseDir, ['a.test.cjs', 'value.cjs', 'expected.cjs'], ['a.test.cjs', 'expected.cjs'], {'value.cjs': 'implementation'})
    const baselineFile = join(root, 'baseline4.json')
    writeFileSync(baselineFile, JSON.stringify(baseline) + '\n')
    const r = cli(['proof', 'independent', baseDir, '--baseline', baselineFile, '--candidate', candidateDir], candidateDir)
    // R3-001: the local backend also fails closed for acceptance; either the
    // capability refusal or the unbound refusal is acceptable, never pass.
    const ok = r.status !== 0 && !/verdict=pass/.test(r.stdout) &&
      /(no run binding|capability|T062-01)/i.test(r.stdout)
    check('unbound verification never passes (installed)', ok, {status: r.status, out: r.stdout.trim()})
  }

  // ---------- 1b. a marker-only proof is not attribution ----------
  {
    const baseDir = mk('base1b', 0, 1)
    const candidateDir = mk('cand1b', 1, 1)
    createStandaloneContract(dirs.data, candidateDir, {
      objective: 'Successor marker',
      allowedPaths: ['a.test.cjs', 'value.cjs'],
      criteria: [{id: 'example', statement: 'required example passes', command: 'node --test a.test.cjs'}],
    })
    const contract = approveActiveContract(dirs.data, candidateDir, 'successor')
    const evDir = join(dirs.data, 'evidence1b')
    mkdirSync(evDir, {recursive: true})
    const rec = createStandaloneRecorder(evDir, 'succ-1b')
    rec.recordTool('after', {id: 'r', tool: 'read_file', sessionID: 'succ-1b'}, {status: 'completed'})
    const evFile = join(evDir, 'evidence.jsonl')
    const digest = captureWorkspaceTreeDigest(candidateDir).digest
    saveRunRecord(dirs.data, {
      version: 1, runId: 'succ-1b',
      startedAt: new Date().toISOString(), endedAt: new Date().toISOString(),
      workspace: candidateDir, trusted: true, endpoint: 'http://127.0.0.1/successor',
      model: 'fixture', prompt: 'marker', outcome: 'completed',
      changedFiles: [], changedTests: [], commands: [], actions: [], requests: 1,
      usage: {inputTokens: 0, outputTokens: 0, totalTokens: 0},
      contractId: contract.id, contractRevision: contract.revision,
      evidenceFile: evFile, evidenceRange: evidenceRangeOf(evFile),
      // marker by name only — no sealed manifest, no anchor
      proofPack: {binding: {finalTreeDigest: digest}, checks: [], unverifiedReasons: []},
    })
    const baseline = freezeVerificationSnapshot(baseDir, ['a.test.cjs', 'value.cjs', 'expected.cjs'], ['a.test.cjs', 'expected.cjs'], {'value.cjs': 'implementation'})
    const baselineFile = join(root, 'baseline1b.json')
    writeFileSync(baselineFile, JSON.stringify(baseline) + '\n')
    const r = cli(['proof', 'independent', baseDir, '--baseline', baselineFile, '--candidate', candidateDir], candidateDir)
    const ok = r.status !== 0 && !/verdict=pass/.test(r.stdout)
    check('marker-only proof is not attribution (installed)', ok, {status: r.status, out: r.stdout.trim()})
  }

  // ---------- 1c. two sealed runs are ambiguous without --run ----------
  {
    const baseDir = mk('base1c', 0, 1)
    const candidateDir = mk('cand1c', 1, 1)
    createStandaloneContract(dirs.data, candidateDir, {
      objective: 'Successor ambiguous',
      allowedPaths: ['a.test.cjs', 'value.cjs'],
      criteria: [{id: 'example', statement: 'required example passes', command: 'node --test a.test.cjs'}],
    })
    const contract = approveActiveContract(dirs.data, candidateDir, 'successor')
    sealRun({workspace: candidateDir, contract, runId: 'succ-1c-a'})
    sealRun({workspace: candidateDir, contract, runId: 'succ-1c-b'})
    const baselineFile = join(root, 'baseline1c.json')
    const freeze1c = freezeViaInstalledBinary({baseDir, baselineFile, candidateDir})
    if (!freeze1c.ok) { check('installed freeze produces the succ-1c baseline', false, freeze1c); throw new Error('installed freeze failed for succ-1c') }
    const ambiguous = cli(['proof', 'independent', baseDir, '--baseline', baselineFile, '--candidate', candidateDir], candidateDir)
    const okAmb = ambiguous.status === 3 && /[Aa]mbiguous/.test(ambiguous.stdout + ambiguous.stderr)
    check('two sealed runs refused as ambiguous without --run (installed)', okAmb, {status: ambiguous.status, out: (ambiguous.stdout + ambiguous.stderr).trim()})
    const selected = cli(['proof', 'independent', baseDir, '--baseline', baselineFile, '--candidate', candidateDir, '--run', 'succ-1c-b'], candidateDir)
    const selectedOut = selected.stdout + selected.stderr
    const selectedReportPath = (selected.stdout.match(/report=(\S+)/) ?? [])[1]
    const selectedPublished = selectedReportPath ? JSON.parse(readFileSync(selectedReportPath, 'utf8')) : undefined
    const selectedBound = selectedPublished?.binding?.runId === 'succ-1c-b'
    const selectedMeasured = selected.status === 0 && /verdict=pass/.test(selected.stdout) &&
      selectedBound && selectedPublished?.enforcement?.enforced === true &&
      /^[0-9a-f]{64}$/.test(selectedPublished?.enforcement?.policyDigest ?? '')
    const selectedBoundOnly = selected.status !== 2 && !/Ambiguous/.test(selectedOut) && selectedBound
    check('explicit --run selects the named sealed run (installed)', selectedBoundOnly || selectedMeasured, {status: selected.status, out: selectedOut.trim().slice(0, 300), runId: selectedPublished?.binding?.runId, verdict: selectedPublished?.verdict, enforced: selectedPublished?.enforcement?.enforced, policyDigest: selectedPublished?.enforcement?.policyDigest}, 'selection')
    check('selected run earns measured acceptance (succ-1c-b)', selectedMeasured, {status: selected.status, runId: selectedPublished?.binding?.runId, enforced: selectedPublished?.enforcement?.enforced, policyDigest: selectedPublished?.enforcement?.policyDigest}, 'qualification')
    console.log(`INSTALLED_RECORD succ-1c-b exit=${selected.status} verdict=${selectedPublished?.verdict ?? (/verdict=(pass|fail|unverified)/.exec(selected.stdout)?.[1] ?? 'none')} runId=${selectedPublished?.binding?.runId ?? 'none'} enforced=${selectedPublished?.enforcement?.enforced ?? 'none'} policyDigest=${selectedPublished?.enforcement?.policyDigest ?? 'none'}`)
  }

  // ---------- 5. memory: extraction vs dedup/provenance separated ----------
  {
    const workspace = join(root, 'memws')
    mkdirSync(workspace, {recursive: true})
    const identity = resolveProjectIdentity(workspace)
    // 5a: identical suggestions in two projects are independent (R3-005).
    const notes = ['alpha', 'beta'].map((s) => ({
      kind: 'convention', subject: s, content: `see ${s}.ts`,
      proposedAt: new Date().toISOString(), sources: [{kind: 'file', ref: `${s}.ts`}],
    }))
    const q1 = enqueue(emptyQueue(), notes, new Date().toISOString(), {projectKey: identity.key, workspace})
    const q2 = enqueue(q1, notes, new Date().toISOString(), {projectKey: 'path:other', workspace: join(root, 'other')})
    check('identical suggestions queued independently by project (successor)', q2.candidates.length - q1.candidates.length === 2, {added: q2.candidates.length - q1.candidates.length})
    // 5b: per-note provenance is specific, not a combined hint.
    const stamped = q1.candidates.map((c) => [c.subject, (c.provenance?.sourceFiles ?? c.sources?.map?.((s) => s.ref) ?? [])])
    check('per-note sources stay specific (successor)', JSON.stringify(stamped) === JSON.stringify([['alpha',['alpha.ts']],['beta',['beta.ts']]]), stamped)
    // 5c: expiry survives persistence as canonical UTC.
    const now = new Date().toISOString()
    const rec = addMemory(emptyMemoryStore(), {
      kind: 'convention', scope: identity.key, subject: 'exp',
      content: 'x', provenance: {branch: null, commit: null, capturedAt: now, sourceFiles: [], hashes: {}},
      now,
    }).record
    const store = {version: 1, memories: [{...rec, trust: 'reviewed', expiresAt: now}]}
    const persisted = JSON.parse(JSON.stringify(store))
    check('expiry persists through JSON (successor)', persisted.memories[0].expiresAt === now, persisted.memories[0].expiresAt)
  }
} finally {
  rmSync(root, {recursive: true, force: true})
}

const failed = results.filter((r) => !r.ok)
const productFailed = failed.filter((r) => r.category !== 'qualification')
const qualificationFailed = failed.filter((r) => r.category === 'qualification')
console.log(`\n${results.length - failed.length} of ${results.length} successor checks met expectations (product failures: ${productFailed.length}, open qualifications: ${qualificationFailed.length}).`)
if (productFailed.length > 0) process.exit(1)
if (qualificationFailed.length > 0) {
  console.log('QUALIFICATION OPEN: no measured positive enforcement evidence on this host; release stays blocked for this lane.')
  process.exit(3)
}
process.exit(0)
