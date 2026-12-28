/**
 * Flow tests for the UI-facing glue that index.ts wires: the read-only mode
 * controller (plan/spec) and the /adx-config command.
 *
 * These are the behaviors a refactor of the entry point could break silently:
 * the persisted mode flags, the tool-set swap/restore, the read-only bash
 * guard, and the config editor's write + change summary. A fake pi + a
 * scriptable ctx (scripts/fake-pi.mjs) drive the real src modules.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fakeCtx, fakePi, loadSrc } from './fake-pi.mjs'

// Hermetic: never inherit the flow-child env (it redirects the state file).
delete process.env.ADX_CHILD
delete process.env.ADX_FLOW_STATE

const { createModeController } = await loadSrc('mode-controller.ts')
const { createConfigCommandHandler } = await loadSrc('config-command.ts')
const { loadState, mutateState } = await loadSrc('store.ts')
const { setConfigValue } = await loadSrc('config.ts')

let failures = 0
function check(label, condition, detail) {
  if (condition) {
    console.log(`PASS: ${label}`)
  } else {
    failures += 1
    console.log(`FAIL: ${label}${detail === undefined ? '' : ` — ${detail}`}`)
  }
}

const scratch = mkdtempSync(join(tmpdir(), 'adx-flow-ui-'))
const projectConfig = join(scratch, '.pi', 'adx-workflow.json')
writeFileSync(join(scratch, 'index.js'), 'export const x = 1\n')
const stateFile = () => join(scratch, '.pi', 'adx-flow', 'state', 'flow-ui.json')
// The user config file is ~/.pi/agent/adx-workflow.json (outside the scratch
// repo): point HOME at the scratch so a test never reads/writes the real one.
process.env.HOME = scratch

/** The mode flags are persisted fire-and-forget (the controller keeps the
 *  promise for the launch paths), so poll until the value settles. */
const afterPersist = async (isSettled) => {
  for (let i = 0; i < 200; i += 1) {
    const state = await loadState(scratch, 'flow-ui')
    if (isSettled(state)) return state
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return loadState(scratch, 'flow-ui')
}

// ------------------------------------------------------------------ mode controller
{
  // Role/model pairs the controller asked the session-model switch for.
  const modelSwitches = []
  let modelRestores = 0
  const { pi, activeTools } = fakePi({ activeTools: ['read', 'bash', 'edit', 'write'] })
  const { ctx, notes } = fakeCtx({ cwd: scratch, sessionId: 'flow-ui' })
  let config = {}
  const modes = createModeController({
    pi,
    ctx: () => ctx,
    sessionId: () => 'flow-ui',
    config: () => config,
    sessionModels: {
      apply: async (role, model) => modelSwitches.push([role, model]),
      restore: async () => {
        modelRestores += 1
      },
    },
    autoMode: () => false,
    notify: (msg, level) => notes.push(`${level ?? 'info'}: ${msg}`),
  })
  modes.enterPlanMode()
  check('plan mode blocks write tools', !activeTools().includes('edit'), activeTools().join(','))
  check('plan mode keeps the read-only allowlist', activeTools().includes('read'))
  check(
    'plan mode notifies the user',
    notes.some((n) => n.includes('plan mode ON')),
  )
  check(
    'plan mode asks for the config planning model',
    modelSwitches.length === 1 && modelSwitches[0][0] === 'plan',
    JSON.stringify(modelSwitches),
  )
  const persisted = await afterPersist((s) => s.planMode === true)
  check(
    'plan mode persists its flag',
    persisted.planMode === true,
    JSON.stringify(persisted.planMode),
  )

  await modes.exitPlanMode()
  check('exit plan mode restores edit', activeTools().includes('edit'), activeTools().join(','))
  const afterExit = await afterPersist((s) => s.planMode === false && existsSync(stateFile()))
  check('exit plan mode clears the flag', afterExit.planMode === false)

  // The planning tool set is the read-only allowlist; ask_user is registered
  // as a pi tool and stays callable in plan mode.
  modes.enterPlanMode()
  check(
    'plan mode tool set is the read-only allowlist',
    activeTools().every((t) => ['read', 'bash', 'grep', 'find', 'ls', 'ask_user'].includes(t)),
    activeTools().join(','),
  )
  await modes.exitPlanMode()

  // Spec mode is the other read-only mode: spec_write is its only write
  // channel. (Entered from build mode here — the plan→spec switch below is
  // checked separately, it swaps the tool set fire-and-forget.)
  modes.enterSpecMode('SPEC.md')
  check(
    'spec mode swaps to its own read-only tool set',
    activeTools().includes('spec_write') && !activeTools().includes('edit'),
    activeTools().join(','),
  )
  const specState = await afterPersist((s) => s.specMode === true)
  check('spec mode persists its pinned path', specState.specPath === 'SPEC.md')

  // plan ↔ spec are mutually exclusive: entering one exits the other.
  modes.enterPlanMode()
  await new Promise((resolve) => setTimeout(resolve, 50))
  check(
    'entering plan mode exits spec mode',
    !activeTools().includes('spec_write') && activeTools().includes('read'),
    activeTools().join(','),
  )
  const specCleared = await afterPersist((s) => s.specMode === false)
  check('entering plan mode clears the spec flag', specCleared.specMode === false)
  await modes.exitReadOnlyModes()
  check('exitReadOnlyModes leaves build mode', activeTools().includes('edit'))
  // Every plan-mode exit hands the session model back; the plan→spec switch
  // does not (it re-applies the same planning role right after).
  check('a read-only exit restores the session model', modelRestores >= 3, String(modelRestores))

  // The read-only bash guard is what actually enforces the mode.
  const { planModeBashGuard } = await loadSrc('modes.ts')
  check(
    'read-only bash guard refuses a write command',
    planModeBashGuard({ command: 'rm -rf node_modules' }, () => {}) !== undefined,
  )
  check(
    'read-only bash guard allows a read command',
    planModeBashGuard({ command: 'ls -la' }, () => {}) === undefined,
  )
}

// ------------------------------------------------------------------ /adx-config
{
  const configPath = join(scratch, '.pi', 'adx-workflow.json')
  const userConfig = join(scratch, '.pi', 'agent', 'adx-workflow.json')
  const { pi } = fakePi()
  const fake = fakeCtx({
    cwd: scratch,
    mode: 'rpc',
    selectScript: [
      // 1. scope picker → the project file
      (title, opts) => opts.find((o) => o.startsWith('Project')),
      // 2. menu rows → toggle showWidget (the first scalar row)
      (title, opts) => opts.find((o) => o.startsWith('showWidget')),
      // 3. menu → Done
      (title, opts) => opts.find((o) => o === 'Done'),
    ],
  })
  let config = {}
  const handler = createConfigCommandHandler({
    reload: (cwd) => {
      config = JSON.parse(
        existsSync(join(cwd, '.pi', 'adx-workflow.json'))
          ? readFileSync(join(cwd, '.pi', 'adx-workflow.json'), 'utf8')
          : '{}',
      )
    },
    effective: () => config,
  })
  await handler('', fake.ctx)

  const written = existsSync(configPath) ? JSON.parse(readFileSync(configPath, 'utf8')) : {}
  check(
    'config editor writes the toggled key',
    written.showWidget === false,
    JSON.stringify(written),
  )
  check(
    'config editor asks for a scope first',
    fake.selects[0]?.title.includes('which file to edit'),
  )
  check(
    'config editor summarises its changes',
    fake.notes.some((n) => n.includes('config updated') && n.includes('showWidget=false')),
    fake.notes.join(' | '),
  )

  // "set" defaults to the USER file — one write, no scope prompt.
  fake.notes.length = 0
  const selectsBeforeSet = fake.selects.length
  await handler('set showWidget=true', fake.ctx)
  const afterSet = JSON.parse(readFileSync(userConfig, 'utf8'))
  check('/adx-config set writes the key', afterSet.showWidget === true, JSON.stringify(afterSet))
  check('/adx-config set skips the scope picker', fake.selects.length === selectsBeforeSet)
  check(
    '/adx-config set rejects an unknown key',
    (await handler('set nope=1', fake.ctx),
    fake.notes.some((n) => n.includes('unknown config key'))),
  )
  check(
    '/adx-config show prints the effective config',
    (await handler('show', fake.ctx),
    fake.notes.some((n) => n.includes('adx config — effective:'))),
  )
}

console.log(failures === 0 ? '\nALL FLOW-UI CHECKS PASSED ✅' : `\n${failures} CHECK(S) FAILED ❌`)
rmSync(scratch, { recursive: true, force: true })
process.exit(failures === 0 ? 0 : 1)
