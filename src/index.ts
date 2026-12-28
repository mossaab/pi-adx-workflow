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
 *
 * This file is the composition root: it owns the per-session state (ctx,
 * config, session id, auto mode), builds the executor / mode controller /
 * session-model switch, and registers the tools, commands and events. The
 * behavior lives in the modules it wires — commands.ts, mode-controller.ts,
 * config-command.ts, executor.ts, tools.ts, modes.ts.
 */

import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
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
  planModeBashGuard,
  CODE_EXEC_TOOLS,
  planModeExecGuard,
} from './modes.js'
import { loadState, onStateWarning, setLegacyAdoption } from './store.js'
import { composeSpecMarkdown, defaultSpecPath, writeSpecFile } from './spec.js'
import { relative, resolve as resolvePath } from 'node:path'
import { refreshFlowWidget } from './widgets.js'
import { createAskUserTool } from './ask-user.js'
import { ensureUserConfig, loadConfig, type AdxConfig } from './config.js'
import { createConfigCommandHandler } from './config-command.js'
import { createModeController } from './mode-controller.js'
import { registerCommands } from './commands.js'
import { SessionModelSwitch } from './models.js'

// The executor is a class wired here with the session's live ctx, config and
// model switch: index.ts is the composition root (see executor.ts for the
// workflow-step → conversational-model mapping).
import { AdxExecutor } from './executor.js'

export default function adxWorkflowExtension(pi: ExtensionAPI): void {
  // ------------------------------------------------------------------ child mode
  // When spawned by the executor (ADX_CHILD=1), the child session only needs
  // the flow_meta tool — no executor, commands, widgets or events, so nothing
  // in the child can advance (or corrupt) the parent's workflow state.
  if (process.env.ADX_CHILD === '1') {
    pi.registerTool(createFlowMetaTool())
    return
  }

  // ------------------------------------------------------------------ session state
  let ctx: ExtensionContext | undefined
  /** User/project config (loaded at session_start; defaults until then). */
  let config: AdxConfig = {}
  /** Pi session id — keys the per-session adx state file (own plan per session). */
  let sessionId: string | undefined
  /** Unattended pipeline (--adx-auto / config autoMode): no approvals, no ask_user. */
  let autoMode = false

  const notify = (
    c: ExtensionContext | undefined,
    msg: string,
    level?: 'info' | 'warning' | 'error',
  ): void => {
    c?.ui.notify(msg, level ?? 'info')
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
    notify: (msg, level) => notify(ctx, msg, level),
  })

  const executor = new AdxExecutor({
    pi,
    notify: (msg, level) => notify(ctx, msg, level),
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
    notify(c, `adx: ${what} failed — ${err instanceof Error ? err.message : String(err)}`, 'error')
  }

  // Surface store-level state-file warnings (corrupt reset, version mismatch)
  // in the TUI — a console.warn alone is easy to miss.
  onStateWarning((msg) => notify(ctx, msg, 'warning'))

  // ------------------------------------------------------------------ modes
  // Plan/spec read-only modes (tool swap, badge, persisted flags, planning model)
  // live in mode-controller.ts — this file only wires them and the commands.
  const modes = createModeController({
    pi,
    ctx: () => ctx,
    sessionId: () => sessionId,
    config: () => config,
    sessionModels,
    autoMode: () => autoMode,
    notify: (msg, level) => notify(ctx, msg, level),
  })

  /** /adx-config lives in config-command.ts (editor / show / set). */
  const configCommand = createConfigCommandHandler({
    reload: (cwd) => {
      config = loadConfig(cwd)
    },
    effective: () => config,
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
        if (ctx) await modes.exitPlanMode()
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
      notify: (m, l) => notify(ctx, m, l),
    }),
  )

  // Spec-mode write channel: the ONLY way spec mode touches the filesystem.
  // defaultActive: false — it is activated only while spec mode is on.
  pi.registerTool(
    createSpecWriteTool({
      cwd: () => ctx?.cwd,
      pinnedPath: () => modes.specPath(),
      notify: (m, l) => notify(ctx, m, l),
      onWritten: (absPath) => {
        if (modes.specMode()) void modes.exitSpecMode()
      },
    }),
  )

  // ------------------------------------------------------------------ commands
  // The handlers live in commands.ts; this file only wires them to pi.
  registerCommands({
    pi,
    setCtx: (c) => {
      ctx = c
    },
    config: () => config,
    sessionId: () => sessionId,
    executor,
    modes,
    configCommand,
    notify,
    withConfigDefaults,
    executorFail,
  })

  pi.registerShortcut('ctrl+alt+a', {
    description: 'Toggle adx plan/spec mode (spec mode exits; plan mode enters/toggles)',
    handler: async (c) => {
      ctx = c
      if (modes.specMode()) await modes.exitSpecMode()
      else if (modes.planMode()) await modes.exitPlanMode()
      else modes.enterPlanMode()
    },
  })

  // ------------------------------------------------------------------ events
  pi.on('session_start', async (event, c) => {
    ctx = c
    sessionId = c.sessionManager.getSessionId()
    // First run: give the user a ready-to-edit config file with the defaults.
    const created = ensureUserConfig()
    if (created) notify(c, `adx: created default config at ${created} (edit to customize)`)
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
      modes.reset()
      if (pi.getFlag('adx-auto') === true || config.autoMode === true) {
        autoMode = true
        modes.enterPlanMode()
      } else if (config.defaultPlanMode === true) {
        modes.enterPlanMode()
      }
      return
    }

    // resume / startup / reload: restore this session's persisted state
    // (per-session file; a legacy in-flight run is adopted as a one-time
    // migration, resuming the plan/run from the last stop).
    setLegacyAdoption(true)
    const state = await loadState(c.cwd, sessionId)
    if (state.execution && state.execution.status !== 'done') {
      notify(
        c,
        `adx: restoring workflow "${state.execution.workflowName}" (status: ${state.execution.status})`,
      )
      await executor.restore(state, c)
    } else if (pi.getFlag('adx-auto') === true || config.autoMode === true) {
      // Unattended pipeline: straight into plan mode (refine the provided
      // points, then flow_plan_done hands off to build-verify automatically).
      // CLI flag wins; config.autoMode is its persistent equivalent.
      autoMode = true
      modes.enterPlanMode()
    } else if (config.defaultPlanMode === true) {
      // Config: start every session in plan mode (user-driven hand-off).
      modes.enterPlanMode()
    } else if (state.planMode === true) {
      // The session was stopped mid-plan: restore plan mode so the user can
      // pick up the unfinished plan (criteria are already in the state file).
      // A finished run leaves planMode=false (the launch path persists it
      // before the first executor persist), so this only fires for a plan
      // that was genuinely left open — including a fresh plan started after
      // a previous run finished.
      modes.enterPlanMode()
      notify(
        c,
        'adx: plan mode restored (unfinished plan from last stop — continue with flow_meta, then /adx-run)',
      )
    } else if (state.specMode === true) {
      // The session was stopped mid-spec: restore spec mode (the spec file is
      // still pending — continue, then call spec_write once).
      modes.enterSpecMode(state.specPath)
      notify(
        c,
        'adx: spec mode restored (unfinished spec from last stop — continue, then call spec_write once)',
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
    if (modes.specMode()) {
      sections['adx-spec'] = SPEC_PROMPT_SECTION.trim()
      delete sections['adx-plan']
      delete sections['adx-impl']
    } else if (modes.planMode()) {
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
    if (!(modes.planMode() || modes.specMode())) return
    const args = (event.input ?? {}) as Record<string, unknown>
    let problem: string | undefined
    if (event.toolName === 'bash') {
      problem = planModeBashGuard(args, (msg) => notify(ctx, msg, 'warning'))
    } else if (CODE_EXEC_TOOLS.has(event.toolName)) {
      problem = planModeExecGuard(event.toolName, args, (msg) => notify(ctx, msg, 'warning'))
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
      notify(ctx, 'adx: run aborted — the workflow is resumable with /adx-resume')
    }
  })
}
