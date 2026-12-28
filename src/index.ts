/**
 * adx-workflow extension entry point.
 *
 * plan → build/verify → review → summarize workflow for
 * pi-coding-agent. Flow sub-agents (verifier / code reviewer) are spawned
 * as isolated `pi -p` child processes (in-house propagation — see
 * subagent.ts); no pi-subagents dependency.
 *
 * Commands:
 *   /adx-plan             enter plan mode (read-only; planner proposes criteria)
 *   /adx-spec [path]      enter spec mode (read-only brainstorm/research; writes a spec file, no build)
 *   /adx-approve          approve the plan/spec: switch to build mode (no launch)
 *   /adx-run [workflow]   switch to build mode + launch a workflow (default: the configured build one)
 *   /adx-status           show current workflow state
 *   /adx-resume           resume a blocked/waiting workflow
 *   /adx-cancel           cancel the current workflow run
 *   /adx-config           open the config editor (bare) / "show" prints the config / "set key=value [project]"
 * Flag:
 *   --adx-auto         unattended pipeline: plan → build → verify → recap without approvals
 * Shortcut:
 *   Ctrl+Alt+A   toggle plan mode
 */

import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from '@earendil-works/pi-coding-agent'
import { getSettingsListTheme } from '@earendil-works/pi-coding-agent'
import { SettingsList, type SettingItem } from '@earendil-works/pi-tui'
import {
  createFlowMetaTool,
  createFlowStepDoneTool,
  createFlowPlanDoneTool,
  createSpecWriteTool,
} from './tools.js'
import {
  PLANNER_PROMPT_SECTION,
  AUTO_PLANNER_PROMPT_SECTION,
  BUILDER_PROMPT_SECTION,
  SPEC_PROMPT_SECTION,
  activatePlanModeTools,
  getBuildModeTools,
  getSpecModeTools,
  planModeBashGuard,
  CODE_EXEC_TOOLS,
  planModeExecGuard,
} from './modes.js'
import { loadState, mutateState, onStateWarning, setLegacyAdoption } from './store.js'
import { composeSpecMarkdown, defaultSpecPath, specPathError, writeSpecFile } from './spec.js'
import { relative, resolve as resolvePath } from 'node:path'
import { refreshFlowWidget, clearFlowWidget, setModeBadge, type ModeBadgeSpec } from './widgets.js'
import { createAskUserTool } from './ask-user.js'
import { loadConfig, type AdxConfig } from './config.js'
import {
  DEFAULT_CONFIG,
  configValueOrigin,
  ensureUserConfig,
  hasConfigFile,
  loadConfigLayers,
  projectConfigPath,
  readConfigRaw,
  setConfigValue,
  setModelRole,
  userConfigPath,
  validateConfigJson,
  writeConfigFile,
} from './config.js'
import {
  MODEL_ROLES,
  MODEL_ROLE_HINT,
  SessionModelSwitch,
  parseModelRef,
  type ModelRole,
} from './models.js'

// The executor is wired in step 6; keep a mutable handle so index.ts can
// forward commands/tools without a circular import.
import { AdxExecutor } from './executor.js'

/** One-line hint per SCALAR config key — /adx-config show + edit menu rows
 *  (the `models` map has its own per-role hints in models.ts). */
const CONFIG_KEY_HINT: Record<Exclude<keyof AdxConfig, 'models'>, string> = {
  defaultPlanMode: 'every new session starts in plan mode',
  showWidget: 'show the bottom flow/criteria widget',
  autoMode: 'unattended plan -> build -> verify -> recap (like --adx-auto)',
  skipReview: 'launch build-verify with skip_review=true by default',
  defaultBuildWorkflow: 'workflow /adx-run launches',
}

/** Where a model role is set: project override > user override > default. */
function modelRoleOrigin(
  role: string,
  layers: { user: AdxConfig; project: AdxConfig },
): 'project' | 'user' | 'default' {
  if (layers.project.models?.[role] !== undefined) return 'project'
  if (layers.user.models?.[role] !== undefined) return 'user'
  return 'default'
}

/** Shared "when does it apply" note after any config write. */
const CONFIG_APPLY_NOTE =
  'showWidget/skipReview/defaultBuildWorkflow apply now; plan/auto modes next session; models apply on next use'

export default function adxWorkflowExtension(pi: ExtensionAPI): void {
  // ------------------------------------------------------------------ child mode
  // When spawned by the executor (ADX_CHILD=1), the child session only needs
  // the flow_meta tool — no executor, commands, widgets or events, so nothing
  // in the child can advance (or corrupt) the parent's workflow state.
  if (process.env.ADX_CHILD === '1') {
    pi.registerTool(createFlowMetaTool())
    return
  }
  let planMode = false
  let autoMode = false
  let specMode = false
  let toolsBeforePlanMode: string[] | undefined
  let toolsBeforeSpecMode: string[] | undefined
  /** Spec file location pinned via /adx-spec <path> (relative to cwd). */
  let specPath: string | undefined
  let ctx: ExtensionContext | undefined
  /** User/project config (loaded at session_start; defaults until then). */
  let config: AdxConfig = {}
  /** Pi session id — keys the per-session adx state file (own plan per session). */
  let sessionId: string | undefined
  /** Latest pending plan/spec flag persist — launch paths await this chain. */
  let pendingModePersist: Promise<unknown> = Promise.resolve()

  /**
   * Persist the plan-mode flag into the session's state file (resume-friendly).
   * Returns the write promise: launch paths AWAIT it so the executor's next
   * persist() (load + save) sees planMode=false — a fire-and-forget write
   * used to lose that race, leaving finished runs with planMode=true.
   */
  function persistPlanMode(on: boolean): Promise<void> {
    const c = ctx
    if (!c) return Promise.resolve()
    const sid = sessionId ?? c.sessionManager.getSessionId()
    const p = mutateState(c.cwd, sid, (state) => {
      state.planMode = on
    }).catch(() => {
      /* best effort — the in-memory flag is authoritative */
    })
    pendingModePersist = p
    return p
  }

  /** Persist the spec-mode flag (and its pinned spec path) for resume. */
  function persistSpecMode(on: boolean, path?: string): Promise<void> {
    const c = ctx
    if (!c) return Promise.resolve()
    const sid = sessionId ?? c.sessionManager.getSessionId()
    const p = mutateState(c.cwd, sid, (state) => {
      state.specMode = on
      state.specPath = on ? path : undefined
    }).catch(() => {
      /* best effort — the in-memory flag is authoritative */
    })
    pendingModePersist = p
    return p
  }

  // ------------------------------------------------------------------ flag
  // `pi --adx-auto "goal: point 1, point 2, ..."` runs the whole pipeline
  // unattended: plan (refine the provided points) → build → verify → recap.
  pi.registerFlag('adx-auto', {
    description:
      'adx auto mode: plan → build → verify → recap without approvals (provide the acceptance points in the message)',
    type: 'boolean',
    default: false,
  })

  // ------------------------------------------------------------------ executor
  // Live session-model switching for the config's plan/build roles (the
  // verify/review/flow roles go to the `pi -p` children via executor.models).
  const sessionModels = new SessionModelSwitch({
    pi,
    ctx: () => ctx,
    notify: (msg, level) => ctx?.ui.notify(msg, level ?? 'info'),
  })

  const executor = new AdxExecutor({
    pi,
    notify: (msg, level) => ctx?.ui.notify(msg, level ?? 'info'),
    updateWidget: () => {
      if (config.showWidget === false) return
      if (ctx) refreshFlowWidget(ctx, sessionId)
    },
    widgetEnabled: () => config.showWidget !== false,
    models: () => config.models,
    sessionModels,
    // Filled in once a ctx is available (session_start)
  })

  /** An executor rejection (e.g. a state-lock timeout) must not surface as an
   *  unhandled promise rejection in a command handler — notify the user. */
  const executorFail = (what: string, err: unknown, c: ExtensionContext): void => {
    c.ui.notify(
      `adx: ${what} failed — ${err instanceof Error ? err.message : String(err)}`,
      'error',
    )
  }

  // Surface store-level state-file warnings (corrupt reset, version mismatch)
  // in the TUI — a console.warn alone is easy to miss.
  onStateWarning((msg) => {
    ctx?.ui.notify(msg, 'warning')
  })

  // ------------------------------------------------------------------ tools
  pi.registerTool(
    createFlowMetaTool(() => {
      if (config.showWidget === false) return
      if (ctx) refreshFlowWidget(ctx, sessionId)
    }),
  )
  pi.registerTool(
    createFlowStepDoneTool(async (info) => {
      executor.markStepDoneCalled()
      await executor.onStepDone(info)
    }),
  )
  // Structured question tool for plan-mode clarification:
  // choice / confirm / text dialogs pause the turn until the user answers
  // (a dismissed prompt = skip → proceed with best judgment).
  pi.registerTool(createAskUserTool())

  /** Apply the config's skipReview default to launch args (explicit args win). */
  function withConfigDefaults(rawArgs: string): string {
    if (config.skipReview !== true) return rawArgs
    if (rawArgs.includes('skip_review')) return rawArgs
    return rawArgs ? `skip_review=true ${rawArgs}` : 'skip_review=true'
  }

  // Planning-complete hand-off: in auto mode it exits plan mode and launches
  // the full build-verify pipeline (no review); in interactive mode the user
  // picks the pipeline/workspace via a picker (or exports a spec and stops).
  pi.registerTool(
    createFlowPlanDoneTool({
      autoMode: () => autoMode,
      launch: (workflow, args) => {
        const c = ctx
        if (!c) return Promise.resolve()
        return executor.launch(workflow, c, args)
      },
      withConfigDefaults,
      exitPlanMode: async () => {
        const c = ctx
        if (c) await exitPlanMode((m, l) => c.ui.notify(m, l ?? 'info'))
      },
      specOnly: async () => {
        // "Spec only — stop": export the stored criteria as a spec document
        // (.pi/specs/<slug>.md) and stop — no workflow is launched.
        const c = ctx
        if (!c) throw new Error('no active session')
        const sid = sessionId ?? c.sessionManager.getSessionId()
        const state = await loadState(c.cwd, sid)
        const criteria = state.metadata['criteria'] ?? []
        const rel = defaultSpecPath(c.cwd)
        const written = await writeSpecFile(
          c.cwd,
          resolvePath(c.cwd, rel),
          composeSpecMarkdown({ criteria, title: 'Session spec' }),
        )
        // Display the concise project-relative form (the written path may carry
        // a collision suffix); the absolute path stays the write source of truth.
        return relative(c.cwd, written)
      },
      notify: (m, l) => ctx?.ui.notify(m, l ?? 'info'),
    }),
  )

  // Spec-mode write channel: the ONLY way spec mode touches the filesystem.
  // defaultActive: false — it is activated only while spec mode is on.
  pi.registerTool(
    createSpecWriteTool({
      cwd: () => ctx?.cwd,
      pinnedPath: () => specPath,
      notify: (m, l) => ctx?.ui.notify(m, l ?? 'info'),
      onWritten: (absPath) => {
        const c = ctx
        specPath = absPath
        if (specMode) void exitSpecMode((m, l) => c?.ui.notify(m, l ?? 'info'))
      },
    }),
  )

  // ------------------------------------------------------------------ mode helpers
  function showBadge(badge: ModeBadgeSpec | undefined): void {
    if (config.showWidget === false) badge = undefined
    if (ctx) setModeBadge(ctx, badge, sessionId)
  }

  function enterPlanMode(notify: (msg: string, level?: 'info' | 'warning' | 'error') => void) {
    if (planMode) return
    // Plan mode and spec mode are mutually exclusive read-only modes.
    // keepModel: enterPlanMode applies the "plan" role right after.
    if (specMode) void exitSpecMode(() => {}, true)
    planMode = true
    toolsBeforePlanMode = pi.getActiveTools()
    let tools = activatePlanModeTools(pi.getActiveTools())
    // Auto mode is unattended: no interactive question tool.
    if (autoMode) tools = tools.filter((t) => t !== 'ask_user')
    pi.setActiveTools(tools)
    void persistPlanMode(true)
    showBadge(
      autoMode
        ? { mode: 'auto', detail: 'plan → build → verify → recap' }
        : {
            mode: 'plan',
            detail: 'read-only · /adx-approve to exit · /adx-run to start',
          },
    )
    // Config model for the planning roles (no-op when models.plan is unset).
    void sessionModels.apply('plan', config.models?.['plan'])
    notify(
      'adx: plan mode ON (read-only). Propose acceptance criteria with flow_meta. Exit: /adx-approve or Ctrl+Alt+A.',
      'info',
    )
  }

  async function exitPlanMode(
    notify: (msg: string, level?: 'info' | 'warning' | 'error') => void,
    keepModel = false,
  ): Promise<void> {
    if (!planMode) return
    planMode = false
    pi.setActiveTools(getBuildModeTools(toolsBeforePlanMode ?? pi.getActiveTools()))
    toolsBeforePlanMode = undefined
    // Badge + notification run synchronously so a fire-and-forget plan↔spec
    // switch (enterSpecMode → void exitPlanMode) can't be clobbered by the
    // pending continuation after the new mode's badge is already set.
    showBadge(undefined)
    notify('adx: plan mode OFF (build mode).', 'info')
    // Hand the session model back — unless the caller switches to a mode that
    // re-applies the same role immediately (plan↔spec switch).
    if (!keepModel) await sessionModels.restore()
    // Last: the persist must land before any launch persist that follows
    // (exitReadOnlyModes / flow_plan_done await this function for that).
    await persistPlanMode(false)
  }

  function enterSpecMode(
    notify: (msg: string, level?: 'info' | 'warning' | 'error') => void,
    pathArg?: string,
  ): void {
    if (specMode) return
    // Spec mode and plan mode are mutually exclusive read-only modes.
    // keepModel: enterSpecMode applies the "plan" role right after.
    if (planMode) void exitPlanMode(() => {}, true)
    specMode = true
    toolsBeforeSpecMode = pi.getActiveTools()
    pi.setActiveTools(getSpecModeTools(pi.getActiveTools()))
    specPath = pathArg || undefined
    void persistSpecMode(true, specPath)
    showBadge({
      mode: 'spec',
      detail: `read-only · /adx-approve to exit${specPath ? ` · spec: ${specPath}` : ''}`,
    })
    // Same planning role as plan mode (no-op when models.plan is unset).
    void sessionModels.apply('plan', config.models?.['plan'])
    notify(
      'adx: spec mode ON (read-only brainstorm/research). Explore, research, then call spec_write ONCE with the full spec markdown. Exit: /adx-approve or Ctrl+Alt+A.',
      'info',
    )
  }

  async function exitSpecMode(
    notify: (msg: string, level?: 'info' | 'warning' | 'error') => void,
    keepModel = false,
  ): Promise<void> {
    if (!specMode) return
    specMode = false
    pi.setActiveTools(getBuildModeTools(toolsBeforeSpecMode ?? pi.getActiveTools()))
    toolsBeforeSpecMode = undefined
    specPath = undefined
    // Badge + notification run synchronously (same reason as exitPlanMode).
    showBadge(undefined)
    notify('adx: spec mode OFF (build mode).', 'info')
    if (!keepModel) await sessionModels.restore()
    await persistSpecMode(false)
  }

  /**
   * Exit whichever read-only mode (plan/spec) is active — used before
   * launching a build. Awaited: the flag persists must land BEFORE the
   * executor's launch persist() (which loads then saves the state file),
   * or the executor would write back the stale planMode=true.
   */
  async function exitReadOnlyModes(
    notify: (msg: string, level?: 'info' | 'warning' | 'error') => void,
  ): Promise<void> {
    if (specMode) await exitSpecMode(notify)
    if (planMode) await exitPlanMode(notify)
    // A fire-and-forget exit (e.g. the Ctrl+Alt+A shortcut) may still be
    // persisting planMode=false: await the pending persist so the launch's
    // loadState (which reads the file directly) cannot read it back stale
    // and write it over the flag.
    await pendingModePersist
  }

  // ------------------------------------------------------------------ commands
  pi.registerCommand('adx-plan', {
    description: 'Enter plan mode (read-only; planner proposes acceptance criteria)',
    handler: async (_args, c) => {
      ctx = c
      enterPlanMode((m, l) => c.ui.notify(m, l ?? 'info'))
    },
  })

  pi.registerCommand('adx-spec', {
    description:
      'Enter spec mode (read-only brainstorming/research; writes a spec file, no build/verify/review). ' +
      'Optional .md path arg, e.g. /adx-spec SPEC.md (default: .pi/specs/<slug>.md)',
    handler: async (args, c) => {
      ctx = c
      if (specMode) {
        c.ui.notify('adx: already in spec mode (exit with /adx-approve or Ctrl+Alt+A)', 'info')
        return
      }
      const raw = (args ?? '').trim()
      if (raw) {
        // The path must be a single token and a valid .md location inside the
        // project — refuse immediately, before the user spends a session on it.
        if (raw.includes(' ')) {
          c.ui.notify(
            'adx: usage: /adx-spec <path.md> (a single .md path inside the project)',
            'warning',
          )
          return
        }
        const problem = specPathError(c.cwd, raw)
        if (problem) {
          c.ui.notify(`adx: ${problem}`, 'warning')
          return
        }
      }
      // keepModel: enterSpecMode below immediately applies the "plan" role.
      if (planMode) void exitPlanMode((m, l) => c.ui.notify(m, l ?? 'info'), true)
      enterSpecMode((m, l) => c.ui.notify(m, l ?? 'info'), raw || undefined)
    },
  })

  // Approve the plan/spec: turn the plan/spec read-only mode off (build mode)
  // without launching a workflow.
  const approveHandler = async (_args: string, c: ExtensionCommandContext) => {
    ctx = c
    if (specMode) await exitSpecMode((m, l) => c.ui.notify(m, l ?? 'info'))
    else if (planMode) await exitPlanMode((m, l) => c.ui.notify(m, l ?? 'info'))
    else c.ui.notify('adx: already in build mode (plan mode is off)', 'info')
  }
  pi.registerCommand('adx-approve', {
    description:
      'Approve the plan/spec: switch to build mode (turn plan/spec mode off) without launching a workflow',
    handler: approveHandler,
  })

  // Generic launcher: switch to build mode and launch a workflow — the
  // configured default one, or an explicit workflow id as the first token.
  const runHandler = async (args: string, c: ExtensionCommandContext) => {
    ctx = c
    if (executor.isActive()) {
      c.ui.notify(
        'adx: a workflow run is already active — /adx-status to inspect it, /adx-cancel to abort it, then /adx-run again',
        'warning',
      )
      return
    }
    await exitReadOnlyModes((m, l) => c.ui.notify(m, l ?? 'info'))
    // First bare token (no '=') names the workflow; the rest are key=value params.
    const tokens = (args ?? '').trim().split(/\s+/).filter(Boolean)
    const first = tokens[0]
    const hasWorkflowToken = first !== undefined && !first.includes('=')
    const workflow = hasWorkflowToken
      ? first
      : config.defaultBuildWorkflow === 'build-verify'
        ? 'build-verify'
        : 'build'
    const params = hasWorkflowToken ? tokens.slice(1).join(' ') : tokens.join(' ')
    try {
      await executor.launch(
        workflow,
        c,
        workflow === 'build-verify' ? withConfigDefaults(params) : params,
      )
    } catch (err) {
      executorFail('launch', err, c)
    }
  }
  pi.registerCommand('adx-run', {
    description:
      'Switch to build mode and launch a workflow (default: the configured build one). Pass a workflow id as the first token, e.g. /adx-run pr-review pr_number=123',
    handler: runHandler,
  })

  pi.registerCommand('adx-status', {
    description: 'Show the current adx workflow state',
    handler: async (_args, c) => {
      ctx = c
      await executor.showStatus(c)
    },
  })

  pi.registerCommand('adx-resume', {
    description: 'Resume a blocked or waiting adx workflow',
    handler: async (_args, c) => {
      ctx = c
      try {
        await executor.resume(c)
      } catch (err) {
        executorFail('resume', err, c)
      }
    },
  })

  pi.registerCommand('adx-cancel', {
    description: 'Cancel the current adx workflow run',
    handler: async (_args, c) => {
      ctx = c
      try {
        await executor.cancel(c)
      } catch (err) {
        executorFail('cancel', err, c)
      }
      if (config.showWidget !== false) clearFlowWidget(c, sessionId)
    },
  })

  pi.registerCommand('adx-config', {
    description:
      'Open the adx config editor; "show" prints the effective config; "set <key>=<value> [project]" updates the config file',
    handler: async (args, c) => {
      ctx = c
      const raw = (args ?? '').trim()
      const keys = Object.keys(DEFAULT_CONFIG) as Exclude<keyof AdxConfig, 'models'>[]
      const toValue = (v: string): boolean | string =>
        v === 'true' ? true : v === 'false' ? false : v
      let effective: Omit<Required<AdxConfig>, 'models'> & Pick<AdxConfig, 'models'> = {
        ...DEFAULT_CONFIG,
        ...config,
      }
      /** After any write: refresh the in-memory config and the effective view. */
      const reload = (): void => {
        config = loadConfig(c.cwd)
        effective = { ...DEFAULT_CONFIG, ...config }
      }

      // ------------------------------------------------------------------ menu
      if (raw === 'edit' || raw === '') {
        if (!c.hasUI) {
          c.ui.notify(
            'adx config: edit needs an interactive session — use /adx-config show or set',
            'warning',
          )
          return
        }
        const scopeLabel = await c.ui.select('adx config: which file to edit?', [
          `User (all projects) — ${userConfigPath()}`,
          `Project (this repo) — ${relative(c.cwd, projectConfigPath(c.cwd))}`,
        ])
        if (scopeLabel === undefined) {
          c.ui.notify('adx config: cancelled', 'info')
          return
        }
        const scope: 'user' | 'project' = scopeLabel.startsWith('User') ? 'user' : 'project'
        const scopeShown =
          scope === 'user' ? userConfigPath() : relative(c.cwd, projectConfigPath(c.cwd))
        const changes: string[] = []
        const RAW = 'Edit raw JSON…'
        const DONE = 'Done'
        /** Shared raw-JSON edit: ui.editor + validation + write. True when written. */
        const editRawJson = async (): Promise<boolean> => {
          const edited = await c.ui.editor(
            `adx config — ${scope} raw JSON (${scopeShown})`,
            readConfigRaw(c.cwd, scope),
          )
          if (edited === undefined) return false
          const parsed = validateConfigJson(edited)
          if (!parsed.ok) {
            c.ui.notify(`adx config: not written — ${parsed.error}`, 'warning')
            return false
          }
          if (parsed.unknownKeys.length > 0) {
            c.ui.notify(
              `adx config: unknown key(s) kept but ignored: ${parsed.unknownKeys.join(', ')} (valid: ${keys.join(', ')}; models.${MODEL_ROLES.join('/')})`,
              'warning',
            )
          }
          if (!writeConfigFile(c.cwd, scope, parsed.data)) {
            c.ui.notify(`adx config: could not write ${scopeShown} (read-only fs?)`, 'error')
            return false
          }
          reload()
          c.ui.notify(`adx: ${scope} config file rewritten from the raw editor`, 'info')
          return true
        }

        if (c.mode === 'tui') {
          // Native settings editor (pi's own /settings UX via SettingsList):
          // the cursor STAYS on the row, Enter/Space flips the value in place,
          // model rows open a searchable picker (Esc in it = back to the
          // menu), Esc on the menu exits. Every change writes immediately.
          /** Searchable model picker submenu: default ✓ + registry list. */
          const modelPicker = (
            role: ModelRole,
            current: string,
            pick: (value?: string) => void,
          ): SettingsList => {
            const seen = new Set<string>()
            const models = c.modelRegistry
              .getAvailable()
              .filter((m) => !m.type || m.type === 'chat')
              .map((m) => `${m.provider}/${m.id}`)
              .filter((k) => {
                if (seen.has(k)) return false
                seen.add(k)
                return true
              })
              .sort((a, b) => a.localeCompare(b))
            const items: SettingItem[] = [
              {
                id: '__default',
                label: `${current === '(default)' ? '✓ ' : '  '} (default — session/flow default)`,
                currentValue: '(default)',
                values: ['(default)'],
              },
              ...models.map((k) => ({
                id: k,
                label: `${k === current ? '✓ ' : '  '}${k}`,
                currentValue: k,
                values: [k],
              })),
            ]
            return new SettingsList(
              items,
              12,
              getSettingsListTheme(),
              (_id, value) => pick(value),
              () => pick(),
              { enableSearch: true },
            )
          }
          for (;;) {
            const exit = await c.ui.custom<{ raw: boolean }>((_tui, _theme, _kb, done) => {
              const layers = loadConfigLayers(c.cwd)
              const items: SettingItem[] = keys.map((k) => ({
                id: k,
                label: k,
                description: `${CONFIG_KEY_HINT[k]}  (from: ${configValueOrigin(k, layers)})`,
                currentValue: String(effective[k]),
                values:
                  k === 'defaultBuildWorkflow' ? ['build', 'build-verify'] : ['true', 'false'],
              }))
              for (const r of MODEL_ROLES) {
                items.push({
                  id: `model:${r}`,
                  label: `${r} model`,
                  description: `${MODEL_ROLE_HINT[r]}  (from: ${modelRoleOrigin(r, layers)})`,
                  currentValue: config.models?.[r] ?? '(default)',
                  submenu: (cur, pick) => modelPicker(r, cur, pick),
                })
              }
              items.push({
                id: 'raw',
                label: 'Edit raw JSON',
                description: `open ${scopeShown} in the text editor (validated before write), then back here`,
                currentValue: 'open',
                values: ['open'],
              })
              return new SettingsList(
                items,
                Math.min(items.length, 14),
                getSettingsListTheme(),
                (id, value) => {
                  if (id === 'raw') {
                    done({ raw: true })
                    return
                  }
                  if (id.startsWith('model:')) {
                    const role = id.slice('model:'.length)
                    setModelRole(c.cwd, role, value === '(default)' ? undefined : value, scope)
                    reload()
                    changes.push(`models.${role}=${value}`)
                    c.ui.notify(`adx: ${scope} config: models.${role}=${value}`, 'info')
                    return
                  }
                  setConfigValue(
                    c.cwd,
                    id as Exclude<keyof AdxConfig, 'models'>,
                    toValue(value),
                    scope,
                  )
                  reload()
                  changes.push(`${id}=${value}`)
                  c.ui.notify(`adx: ${scope} config: ${id}=${value}`, 'info')
                },
                () => done({ raw: false }),
              )
            })
            if (!exit.raw) break
            if (await editRawJson()) changes.push('raw JSON')
            // reopen the editor after the raw-JSON round trip
          }
        } else {
          // Non-TUI dialog fallback (rpc): select-loop menu, each pick writes
          // immediately. Each row shows the key hint plus where the effective
          // value comes from (project/user override vs built-in default).
          /** Sub-menu to pick a role's model: default | registry list | custom. */
          const pickModel = async (role: ModelRole): Promise<boolean> => {
            const RESET = '(default — session/flow default)'
            const CUSTOM = 'Enter custom…'
            const seen = new Set<string>()
            const list = c.modelRegistry
              .getAvailable()
              .filter((m) => !m.type || m.type === 'chat')
              .map((m) => `${m.provider}/${m.id}`)
              .filter((k) => (seen.has(k) ? false : (seen.add(k), true)))
              .sort((a, b) => a.localeCompare(b))
            let choice = await c.ui.select(
              `adx config — ${scope}: ${role} model (current: ${config.models?.[role] ?? '(default)'})`,
              [RESET, ...list, CUSTOM],
            )
            if (choice === undefined) return false
            if (choice === CUSTOM) {
              const typed = await c.ui.input(
                `adx config — ${role}: model reference`,
                'provider/model-id, e.g. litellm/qwen3.8-27b',
              )
              if (typed === undefined) return false
              choice = typed.trim()
              if (!choice) return false
            }
            if (choice === RESET) {
              setModelRole(c.cwd, role, undefined, scope)
              c.ui.notify(`adx: ${scope} config: models.${role} cleared`, 'info')
              return true
            }
            const ref = parseModelRef(choice)
            if (!ref) {
              c.ui.notify(
                `adx: "${choice}" is not a provider/model-id reference — not set`,
                'warning',
              )
              return false
            }
            if (!c.modelRegistry.find(ref.provider, ref.id)) {
              c.ui.notify(
                `adx: model "${choice}" is not in the registry — saved anyway (checked again at use time)`,
                'warning',
              )
            }
            setModelRole(c.cwd, role, choice, scope)
            c.ui.notify(`adx: ${scope} config: models.${role}=${choice}`, 'info')
            return true
          }
          while (true) {
            const layers = loadConfigLayers(c.cwd)
            const rows = keys.map(
              (k) =>
                `${k} = ${String(effective[k])}  —  ${CONFIG_KEY_HINT[k]}  (${configValueOrigin(k, layers)})`,
            )
            const modelRows = MODEL_ROLES.map(
              (r) => `${r} model = ${config.models?.[r] ?? '(default)'}  —  ${MODEL_ROLE_HINT[r]}`,
            )
            const keyLabel = await c.ui.select(
              `adx config — ${scope} file: ${scopeShown} — pick a row to toggle it`,
              [...rows, ...modelRows, RAW, DONE],
            )
            if (keyLabel === undefined || keyLabel === DONE) break
            if (keyLabel === RAW) {
              if (await editRawJson()) changes.push('raw JSON')
              continue
            }
            const mi = modelRows.findIndex((r) => r === keyLabel)
            if (mi >= 0) {
              if (await pickModel(MODEL_ROLES[mi]!)) {
                reload()
                changes.push(`${MODEL_ROLES[mi]} model`)
              }
              continue
            }
            const i = rows.indexOf(keyLabel)
            if (i < 0 || i >= keys.length) continue
            const key = keys[i]
            const current = effective[key]
            const value: boolean | string =
              key === 'defaultBuildWorkflow'
                ? current === 'build'
                  ? 'build-verify'
                  : 'build'
                : !current
            setConfigValue(c.cwd, key, value, scope)
            reload()
            changes.push(`${key}=${String(value)}`)
            c.ui.notify(`adx: ${scope} config: ${key}=${String(value)}`, 'info')
          }
        }
        if (changes.length > 0) {
          const detail =
            changes.length <= 5 ? ` (${changes.join(', ')})` : ` (${changes.length} changes)`
          c.ui.notify(`adx: ${scope} config updated${detail} — ${CONFIG_APPLY_NOTE}`, 'info')
        } else {
          c.ui.notify('adx config: no changes', 'info')
        }
        return
      }

      // ------------------------------------------------------------------ one-shot set
      if (raw.startsWith('set ')) {
        const kv = raw.slice(4).trim()
        const scope: 'user' | 'project' = kv.endsWith(' project') ? 'project' : 'user'
        const body = scope === 'project' ? kv.slice(0, -8).trim() : kv
        const eq = body.indexOf('=')
        if (eq <= 0) {
          c.ui.notify('usage: /adx-config set <key>=<value> [project]', 'warning')
          return
        }
        const key = body.slice(0, eq).trim()
        const valRaw = body.slice(eq + 1).trim()
        // Model roles are dotted keys: set models.verify=provider/model (empty
        // value clears the role) — kept out of the scalar DEFAULT_CONFIG keys.
        if (key.startsWith('models.')) {
          const role = key.slice('models.'.length)
          if (!(MODEL_ROLES as readonly string[]).includes(role)) {
            c.ui.notify(
              `adx: unknown model role "${role}" (valid: ${MODEL_ROLES.join(', ')})`,
              'warning',
            )
            return
          }
          if (valRaw && !parseModelRef(valRaw)) {
            c.ui.notify(`adx: model must be "provider/model-id" (got "${valRaw}")`, 'warning')
            return
          }
          setModelRole(c.cwd, role, valRaw || undefined, scope)
          reload()
          c.ui.notify(
            `adx: ${scope} config updated (models.${role}=${valRaw || '(cleared)'}) — model choices apply on next use`,
            'info',
          )
          return
        }
        const allowed = Object.keys(DEFAULT_CONFIG) as Exclude<keyof AdxConfig, 'models'>[]
        if (!allowed.includes(key as Exclude<keyof AdxConfig, 'models'>)) {
          c.ui.notify(`adx: unknown config key "${key}" (valid: ${allowed.join(', ')})`, 'warning')
          return
        }
        const value = toValue(valRaw)
        // Type guard: booleans only accept true/false, the workflow key its
        // enum — a stray string would silently win `=== false` checks later.
        if (
          key !== 'defaultBuildWorkflow' &&
          typeof DEFAULT_CONFIG[key as Exclude<keyof AdxConfig, 'models'>] === 'boolean' &&
          typeof value !== 'boolean'
        ) {
          c.ui.notify(`adx: "${key}" must be true or false (got "${valRaw}")`, 'warning')
          return
        }
        if (key === 'defaultBuildWorkflow' && value !== 'build' && value !== 'build-verify') {
          c.ui.notify(
            `adx: "defaultBuildWorkflow" must be "build" or "build-verify" (got "${valRaw}")`,
            'warning',
          )
          return
        }
        setConfigValue(c.cwd, key as keyof AdxConfig, value, scope)
        reload()
        c.ui.notify(
          `adx: ${scope} config updated (${key}=${String(value)}) — ${CONFIG_APPLY_NOTE}`,
          'info',
        )
        return
      }

      // ------------------------------------------------------------------ show (bare / show)
      if (raw !== '' && raw !== 'show') {
        c.ui.notify(
          'usage: /adx-config [show | set <key>=<value> [project]] — bare /adx-config opens the editor',
          'warning',
        )
        return
      }
      const layers = loadConfigLayers(c.cwd)
      const pad = Math.max(...keys.map((k) => k.length))
      const projRel = relative(c.cwd, projectConfigPath(c.cwd))
      c.ui.notify(
        [
          'adx config — effective:',
          ...keys.map(
            (k) =>
              `  ${k.padEnd(pad)}  ${String(effective[k]).padEnd(12)} (${configValueOrigin(k, layers)} · ${CONFIG_KEY_HINT[k]})`,
          ),
          ...MODEL_ROLES.map((r) => {
            const origin =
              r in (layers.project.models ?? {})
                ? 'project'
                : r in (layers.user.models ?? {})
                  ? 'user'
                  : 'default'
            return `  ${`${r} model`.padEnd(pad)}  ${(effective.models?.[r] ?? '(default)').padEnd(12)} (${origin} · ${MODEL_ROLE_HINT[r]})`
          }),
          `  user file:    ${userConfigPath()}${hasConfigFile(c.cwd, 'user') ? '' : '  (absent)'}`,
          `  project file: ${projRel}${hasConfigFile(c.cwd, 'project') ? '' : '  (absent)'}`,
          `  edit: /adx-config · set: /adx-config set <key>=<value> [project] · models: set models.plan=<provider/model>`,
        ].join('\n'),
        'info',
      )
    },
  })

  pi.registerShortcut('ctrl+alt+a', {
    description: 'Toggle adx plan/spec mode (spec mode exits; plan mode enters/toggles)',
    handler: async (c) => {
      ctx = c
      if (specMode) await exitSpecMode((m, l) => c.ui.notify(m, l ?? 'info'))
      else if (planMode) await exitPlanMode((m, l) => c.ui.notify(m, l ?? 'info'))
      else enterPlanMode((m, l) => c.ui.notify(m, l ?? 'info'))
    },
  })

  // ------------------------------------------------------------------ events
  pi.on('session_start', async (event, c) => {
    ctx = c
    sessionId = c.sessionManager.getSessionId()
    // First run: give the user a ready-to-edit config file with the defaults.
    const created = ensureUserConfig()
    if (created)
      c.ui.notify(`adx: created default config at ${created} (edit to customize)`, 'info')
    config = loadConfig(c.cwd)

    if (event.reason === 'new' || event.reason === 'fork') {
      // /new or fork: a brand-new session starts 100% clean — no legacy
      // adoption, no execution restore, no plan/spec mode inherited from a
      // state file. The previous session's in-flight run (if any) stays in
      // ITS per-session state file and is picked up by re-resuming that
      // session. Config-driven entry (auto / defaultPlanMode) still applies.
      setLegacyAdoption(false)
      executor.resetForNewSession()
      // The closure (and the widget's mode badge) lives for the whole pi
      // process, so also drop the PREVIOUS session's in-memory mode state —
      // without this, /new after a plan/spec session would start the new
      // session still in read-only mode (prompt section + tool blocking +
      // footer badge all inherited).
      autoMode = false
      if (planMode || specMode) {
        const saved = planMode ? toolsBeforePlanMode : toolsBeforeSpecMode
        planMode = false
        specMode = false
        specPath = undefined
        toolsBeforePlanMode = undefined
        toolsBeforeSpecMode = undefined
        pendingModePersist = Promise.resolve()
        pi.setActiveTools(getBuildModeTools(saved ?? pi.getActiveTools()))
        showBadge(undefined)
      }
      if (pi.getFlag('adx-auto') === true || config.autoMode === true) {
        autoMode = true
        enterPlanMode((m, l) => c.ui.notify(m, l ?? 'info'))
      } else if (config.defaultPlanMode === true) {
        enterPlanMode((m, l) => c.ui.notify(m, l ?? 'info'))
      }
      return
    }

    // resume / startup / reload: restore this session's persisted state
    // (per-session file; a legacy in-flight run is adopted as a one-time
    // migration, resuming the plan/run from the last stop).
    setLegacyAdoption(true)
    const state = await loadState(c.cwd, sessionId)
    if (state.execution && state.execution.status !== 'done') {
      c.ui.notify(
        `adx: restoring workflow "${state.execution.workflowName}" (status: ${state.execution.status})`,
        'info',
      )
      await executor.restore(state, c)
    } else if (pi.getFlag('adx-auto') === true || config.autoMode === true) {
      // Unattended pipeline: straight into plan mode (refine the provided
      // points, then flow_plan_done hands off to build-verify automatically).
      // CLI flag wins; config.autoMode is its persistent equivalent.
      autoMode = true
      enterPlanMode((m, l) => c.ui.notify(m, l ?? 'info'))
    } else if (config.defaultPlanMode === true) {
      // Config: start every session in plan mode (user-driven hand-off).
      enterPlanMode((m, l) => c.ui.notify(m, l ?? 'info'))
    } else if (state.planMode === true) {
      // The session was stopped mid-plan: restore plan mode so the user can
      // pick up the unfinished plan (criteria are already in the state file).
      // A finished run leaves planMode=false (the launch path persists it
      // before the first executor persist), so this only fires for a plan
      // that was genuinely left open — including a fresh plan started after
      // a previous run finished.
      enterPlanMode((m, l) => c.ui.notify(m, l ?? 'info'))
      c.ui.notify(
        'adx: plan mode restored (unfinished plan from last stop — continue with flow_meta, then /adx-run)',
        'info',
      )
    } else if (state.specMode === true) {
      // The session was stopped mid-spec: restore spec mode (the spec file is
      // still pending — continue, then call spec_write once).
      enterSpecMode((m, l) => c.ui.notify(m, l ?? 'info'), state.specPath)
      c.ui.notify(
        'adx: spec mode restored (unfinished spec from last stop — continue, then call spec_write once)',
        'info',
      )
    }
  })

  pi.on('session_shutdown', () => {
    ctx = undefined
  })

  /** Track manual model selections: when the user picks a model themselves,
   *  the switch drops its memory — adx never restores over a user choice. */
  pi.on('model_select', (event) => sessionModels.onModelSelect(event.model))

  /**
   * Inject the mode prompt section (planner in plan mode, builder while a
   * workflow is running). `systemPromptOptions.sections` is a keyed record;
   * pi diffs it and only patches changed sections (cache-friendly).
   */
  pi.on('before_agent_start', (event) => {
    const sections = event.systemPromptOptions.sections
    if (specMode) {
      sections['adx-spec'] = SPEC_PROMPT_SECTION.trim()
      delete sections['adx-plan']
      delete sections['adx-impl']
    } else if (planMode) {
      sections['adx-plan'] = (
        autoMode ? AUTO_PLANNER_PROMPT_SECTION : PLANNER_PROMPT_SECTION
      ).trim()
      delete sections['adx-impl']
    } else if (executor.isActive()) {
      sections['adx-impl'] = BUILDER_PROMPT_SECTION.trim()
      delete sections['adx-plan']
    } else {
      delete sections['adx-plan']
      delete sections['adx-impl']
      delete sections['adx-spec']
    }
  })

  /** Plan/spec mode: guard code-executing tool calls (bash, ctx_execute, ctx_batch, codemode) against non-read-only operations. */
  pi.on('tool_call', (event) => {
    if (!(planMode || specMode)) return
    const args = (event.input ?? {}) as Record<string, unknown>
    let problem: string | undefined
    if (event.toolName === 'bash') {
      problem = planModeBashGuard(args, (msg) => ctx?.ui.notify(msg, 'warning'))
    } else if (CODE_EXEC_TOOLS.has(event.toolName)) {
      problem = planModeExecGuard(event.toolName, args, (msg) => ctx?.ui.notify(msg, 'warning'))
    }
    if (problem) {
      // Block the call and hand the reason back to the model as a tool result —
      // WITHOUT terminate: the turn continues so the model can adapt (simpler
      // read-only variant, another tool, or proceed with the plan). The mode
      // itself stays on; only this one call is refused.
      return { block: true, reason: problem }
    }
  })
  // ------------------------------------------------------------------ never-stop (auto-continue)
  //
  // When a run ends on an active agent step without flow_step_done (context
  // pressure, stream stop, model pausing mid-reflection…), append a
  // continuation message (with the agent's resume note + criteria status) and
  // request one more provider request. The user never has to press continue.
  // Explicit user aborts (Escape) are respected — /adx-resume is available.
  pi.on('agent_before_settle', async (event) => {
    if (event.outcome === 'aborted') return
    const continuation = await executor.autoContinue()
    if (!continuation) return
    return {
      entries: [
        ...event.entries,
        {
          type: 'custom_message',
          customType: 'adx-continue',
          content: continuation.message,
          display: true,
        },
      ],
      continue: true,
    }
  })

  /** Surface aborts: a settled-aborted run is resumable via /adx-resume. */
  pi.on('agent_settled', (event) => {
    if (event.aborted && executor.isActive()) {
      ctx?.ui.notify('adx: run aborted — the workflow is resumable with /adx-resume', 'info')
    }
  })
}
