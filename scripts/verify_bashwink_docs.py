#!/usr/bin/env python3
"""Read-only completeness and task-consistency verification for Bashwink docs.
Run from the repository root: python3 scripts/verify_bashwink_docs.py
"""
from pathlib import Path
import csv
import re
import sys
import json
import hashlib
from collections import Counter

repo = Path(__file__).resolve().parents[1]
docs = repo / 'docs' / 'bashwink'
harness_plan = repo / 'docs' / 'superpowers' / 'plans' / '2026-12-13-bashwink-harness.md'
phase_totals = {'P0': 9, 'P1': 10, 'P2': 16, 'P3': 24, 'P4': 19, 'P5': 9, 'P6': 9, 'P7': 7}
source_totals = {'v1': 54, 'v2': 37, 'v3': 12}
required_cases = {
    'BW-092': 4, 'BW-093': 4, 'BW-094': 5, 'BW-095': 4, 'BW-096': 4,
    'BW-097': 4, 'BW-098': 5, 'BW-099': 4, 'BW-100': 3, 'BW-101': 3,
    'BW-102': 3, 'BW-103': 4,
}
REQUIRED = [
    'HARNESS_ROADMAP.md',
    'README.md','AGENT_WORKFLOW.md','BASHWINK_MASTER_AGENT_PROMPT.md','AUDIT_REPORT.md','PACKAGE_MANIFEST.json',
    'BASHWINK_PRODUCT_REQUIREMENTS.md','IMPLEMENTATION_BACKLOG.md',
    'ADR-001-FOUNDATION-AND-FORK.md','BASHWINK_FULL_PLAN.md',
    'COMPETITIVE_GAP_RESEARCH.md','BASHWINK_V2_PRD_ADDENDUM.md',
    'BASHWINK_V2_FEATURE_BACKLOG.md','BASHWINK_V2_INTEGRATED_PLAN.md',
    'EXPERIMENTS_AND_EVALUATIONS.md','BASHWINK_PHASE_BY_PHASE_TASK_PLAN.md',
    'BASHWINK_TASKS_90.csv','PHASE_GATE_CHECKLIST.md',
    'IMPLEMENTATION_STATUS.md','DECISIONS.md','TEST_EVIDENCE.md',
    'NEXT_STEPS.md','UPSTREAM_BASELINE.md',
    'PHASE-00-FOUNDATION.md','PHASE-01-CLI-CORE.md',
    'PHASE-02-PROOF-SECURITY.md','PHASE-03-MEMORY-VERIFIER.md',
    'PHASE-04-SANDBOX-AGENTS.md','PHASE-05-EVALUATION.md',
    'PHASE-06-RELEASE.md','PHASE-07-FUTURE.md',
    'reports/BASHWINK_FULL_PLAN.docx',
    'reports/BASHWINK_V2_RESEARCH_AND_ROADMAP.docx',
    'reports/BASHWINK_PHASE_BY_PHASE_TASK_PLAN.docx',
    'reports/BASHWINK_V2_REPORT_READABLE.md',
]
errors=[]
def check(cond, message):
    if not cond: errors.append(message)

check((repo/'AGENTS.md').is_file(),'Missing root AGENTS.md')
# The human contribution path is a gate, not a convenience: without these a contributor cannot know
# the claim flow, the real gate commands, or what "verified" is allowed to mean here.
check((repo/'CONTRIBUTING.md').is_file(),'Missing root CONTRIBUTING.md')
check((repo/'.github'/'PULL_REQUEST_TEMPLATE.md').is_file(),'Missing .github/PULL_REQUEST_TEMPLATE.md')
for path in REQUIRED:
    check((docs/path).is_file(),f'Missing docs/bashwink/{path}')
check(harness_plan.is_file(), 'Missing harness implementation plan')
if (docs/'BASHWINK_TASKS_90.csv').exists():
    with (docs/'BASHWINK_TASKS_90.csv').open(newline='',encoding='utf-8-sig') as f:
        rows=list(csv.DictReader(f))
    ids=[r['ID'] for r in rows]
    taskmap={r['ID']:r for r in rows}
    expected={f'BW-{i:03d}' for i in range(1,92)} | set(required_cases)
    check(len(rows)==len(expected), f'Expected {len(expected)} tasks, found {len(rows)}')
    check(len(set(ids))==len(ids), 'Duplicate task ID')
    check(set(ids)==expected, f'IDs missing/unexpected: {sorted(set(ids)^expected)}')
    check(Counter(r['Source'] for r in rows)==source_totals,'Unexpected v1/v2/v3 task totals')
    phasecounts=Counter(r['Phase'] for r in rows)
    check(phasecounts == phase_totals,f'Unexpected phase task counts: {phasecounts}')
    check(all(r['Status'] in ('Not started','In progress','Blocked','Done','Deferred') for r in rows),'Unexpected task status values')
    graph={}
    for r in rows:
        tid=r['ID']; dep=set(re.findall(r'BW-\d{3}',r['Dependencies'])); graph[tid]=dep
        for d in dep:
            check(d in taskmap, f'{tid} missing dependency {d}')
            if d in taskmap:
                check(int(taskmap[d]['Phase'][1:]) <= int(r['Phase'][1:]), f'{tid} depends on later phase task {d}')
            check(d!=tid, f'{tid} self dependency')
    visit={}
    def dfs(node):
        if visit.get(node)==1:
            errors.append(f'Dependency cycle at {node}')
            return
        if visit.get(node)==2: return
        visit[node]=1
        for d in graph[node]:
            if d in graph: dfs(d)
        visit[node]=2
    for task in graph: dfs(task)
    # A Done task with unfinished dependencies is a register contradiction
    # (audit 2026-12-14: BW-062 was Done while its BW-095 prerequisite was
    # Not started). Dependencies must be Done before a dependent may close.
    statusmap={r['ID']: r['Status'] for r in rows}
    for task, deps in graph.items():
        if statusmap.get(task) != 'Done':
            continue
        for d in deps:
            check(statusmap.get(d) == 'Done',
                  f'{task} is Done but dependency {d} is {statusmap.get(d)}')
    for p,file in enumerate([
        'PHASE-00-FOUNDATION.md','PHASE-01-CLI-CORE.md',
        'PHASE-02-PROOF-SECURITY.md','PHASE-03-MEMORY-VERIFIER.md',
        'PHASE-04-SANDBOX-AGENTS.md','PHASE-05-EVALUATION.md',
        'PHASE-06-RELEASE.md','PHASE-07-FUTURE.md']):
        if not (docs/file).is_file(): continue
        contents=(docs/file).read_text(encoding='utf-8')
        assigned={r['ID'] for r in rows if r['Phase']==f'P{p}'}
        check(assigned.issubset(set(re.findall(r'BW-\d{3}',contents))),f'{file} missing assigned IDs: {assigned-set(re.findall(r"BW-\d{3}",contents))}')
        total = re.search(r'^\*\*Tasks:\*\* (\d+)', contents, re.M)
        check(total and int(total[1]) == len(assigned), f'{file} task total disagrees with register')
        for tid in sorted(assigned.intersection(required_cases)):
            row = taskmap[tid]
            deps = row['Dependencies'].replace(';', ',')
            suffix = f'| {row["Title"]} | {deps} |'
            check(any(line.startswith(f'| [{tid}](') and line.endswith(suffix)
                      for line in contents.splitlines()), f'{file} missing or stale entry for {tid}')
    if harness_plan.is_file():
        plan = harness_plan.read_text(encoding='utf-8')
        # Each harness card has its own test table. Mentions in summaries are insufficient.
        cards = {}
        for section in re.split(r'^#{2,3} ', plan, flags=re.M):
            match = re.match(r'(BW-\d{3}) ', section)
            if match:
                tid = match[1]
                check(tid not in cards, f'Duplicate implementation card for {tid}')
                cards[tid] = section
        for tid, count in required_cases.items():
            check(taskmap.get(tid, {}).get('Source') == 'v3', f'{tid} must be a harness task')
            check(tid in cards, f'Missing implementation card for {tid}')
            cases = re.findall(r'^\| (T\d{3}-\d{2}) \| [^|\n]+ \| .+ \|$', cards.get(tid, ''), re.M)
            for case in range(1, count + 1):
                name = f'T{tid[3:]}-{case:02d}'
                check(cases.count(name) == 1, f'Missing or duplicate test case {name} in {tid}')
    print('Phase tasks:',', '.join(f'{k}={phasecounts[k]}' for k in sorted(phasecounts)))
if '--check-manifest' in sys.argv and (docs/'PACKAGE_MANIFEST.json').exists():
    manifest=json.loads((docs/'PACKAGE_MANIFEST.json').read_text(encoding='utf-8'))
    check(manifest.get('task_count')==sum(phase_totals.values()), 'Manifest task count is stale')
    check(manifest.get('task_sources')==source_totals, 'Manifest source totals are stale')
    check(manifest.get('phase_task_counts')==phase_totals, 'Manifest phase totals are stale')
    check('HARNESS_ROADMAP.md' in manifest['files'], 'Missing harness roadmap hash')
    for rel,info in manifest['files'].items():
        p=docs/rel
        if not p.is_file():
            errors.append(f'Hash check cannot find {rel}')
        elif hashlib.sha256(p.read_bytes()).hexdigest()!=info['sha256']:
            errors.append(f'Hash mismatch since bundle creation: {rel}')
print('Audit:', 'PASS' if not errors else 'FAIL')
for error in errors: print('ERROR:',error)
sys.exit(1 if errors else 0)
