/**
 * Targeted tests for the transition-condition engine:
 * - conditionMet unit table (incl. the recursive all_of composite)
 * - the REAL build-verify `verify` step transitions, evaluated in order,
 *   across criteria-passed/failed × skip_review (the auto-mode regression
 *   where failed criteria skipped the fix loop entirely).
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { createJitiFromPi } from './find-jiti.mjs'

delete process.env.ADX_CHILD
delete process.env.ADX_FLOW_STATE

const createJiti = createJitiFromPi()
const jiti = createJiti(import.meta.url, { cache: false, interopDefault: true })
const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const { conditionMet } = await jiti.import(join(repoRoot, 'src/executor.ts'))

let failures = 0
const check = (name, got, want) => {
  if (got !== want) {
    failures += 1
    console.error(`FAIL: ${name} — got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`)
  } else {
    console.log(`PASS: ${name}`)
  }
}

const outcome = (result) => ({ result, output: {} })
const stateWith = (statuses) => ({
  version: 1,
  metadata: {
    criteria: statuses.map((status, i) => ({
      id: String(i + 1),
      description: `c${i}`,
      status,
    })),
  },
  execution: null,
})
const emptyState = { version: 1, metadata: {}, execution: null }

// ------------------------------------------------------------------ conditionMet unit table
check(
  'step_result match',
  conditionMet({ type: 'step_result', result: 'ok' }, outcome('ok'), emptyState, {}),
  true,
)
check(
  'step_result mismatch',
  conditionMet({ type: 'step_result', result: 'ok' }, outcome('nope'), emptyState, {}),
  false,
)
check(
  'param match',
  conditionMet({ type: 'param', key: 'skip_review', value: 'true' }, outcome('x'), emptyState, {
    skip_review: 'true',
  }),
  true,
)
check(
  'param mismatch (absent)',
  conditionMet({ type: 'param', key: 'skip_review', value: 'true' }, outcome('x'), emptyState, {}),
  false,
)
check('always', conditionMet({ type: 'always' }, outcome('x'), emptyState, {}), true)
check(
  'metadata_all_match all passed',
  conditionMet(
    {
      type: 'metadata_all_match',
      key: 'criteria',
      field: 'status',
      value: 'passed',
    },
    outcome('x'),
    stateWith(['passed', 'passed']),
    {},
  ),
  true,
)
check(
  'metadata_all_match one failed',
  conditionMet(
    {
      type: 'metadata_all_match',
      key: 'criteria',
      field: 'status',
      value: 'passed',
    },
    outcome('x'),
    stateWith(['passed', 'failed']),
    {},
  ),
  false,
)
check(
  'all_of true',
  conditionMet(
    {
      type: 'all_of',
      conditions: [{ type: 'always' }, { type: 'param', key: 'a', value: '1' }],
    },
    outcome('x'),
    emptyState,
    { a: '1' },
  ),
  true,
)
check(
  'all_of false on one leg',
  conditionMet(
    {
      type: 'all_of',
      conditions: [{ type: 'always' }, { type: 'param', key: 'a', value: '1' }],
    },
    outcome('x'),
    emptyState,
    {},
  ),
  false,
)
check(
  'all_of nested',
  conditionMet(
    {
      type: 'all_of',
      conditions: [
        { type: 'all_of', conditions: [{ type: 'always' }] },
        { type: 'step_result', result: 'ok' },
      ],
    },
    outcome('ok'),
    emptyState,
    {},
  ),
  true,
)
check(
  'all_of empty conditions = true',
  conditionMet({ type: 'all_of', conditions: [] }, outcome('x'), emptyState, {}),
  true,
)

// ------------------------------------------------------------------ real verify-step gate order
const def = JSON.parse(readFileSync(join(repoRoot, 'workflows/build-verify.workflow.json'), 'utf8'))
const verify = def.steps.find((s) => s.id === 'verify')
if (!verify) {
  console.error('FAIL: no `verify` step in build-verify workflow')
  process.exit(1)
}
const firstGoto = (statuses, params) => {
  const state = stateWith(statuses)
  for (const t of verify.transitions) {
    if (conditionMet(t.when, outcome('success'), state, params)) return t.goto
  }
  return undefined
}
check(
  'all passed + skip_review → commit_changes',
  firstGoto(['passed', 'passed'], { skip_review: 'true' }),
  'commit_changes',
)
check(
  'all passed, no skip_review → code_review',
  firstGoto(['passed', 'passed'], {}),
  'code_review',
)
check(
  'FAILED + skip_review (auto) → build fix-loop',
  firstGoto(['passed', 'failed'], { skip_review: 'true' }),
  'build',
)
check('FAILED, no skip_review → build fix-loop', firstGoto(['passed', 'failed'], {}), 'build')
check(
  'not-verified (completed) → build fix-loop',
  firstGoto(['passed', 'completed'], { skip_review: 'true' }),
  'build',
)

console.log(failures === 0 ? '\nALL GATE CHECKS PASSED ✅' : `\n${failures} CHECK(S) FAILED ❌`)
process.exit(failures === 0 ? 0 : 1)
