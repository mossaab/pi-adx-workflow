/**
 * adx-workflow: the read-only mode controller (plan / spec).
 *
 * Owns the two mutually-exclusive read-only modes and everything they touch:
 * the mode flags, the tool set swapped into the session, the persisted flags
 * (resume-friendly), the footer mode badge, and the per-role "plan" model
 * applied for the planning roles.
 *
 * Extracted from index.ts so the entry point stays an orchestration file; the
 * ordering guarantees are preserved (see exitReadOnlyModes).
 */

import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { getBuildModeTools, getSpecModeTools, activatePlanModeTools } from './modes.js'
import { setModeBadge, type ModeBadgeSpec } from './widgets.js'
import { mutateState } from './store.js'
import type { SessionModelSwitch } from './models.js'
import type { AdxConfig } from './config.js'

type Notify = (msg: string, level?: 'info' | 'warning' | 'error') => void

export interface ModeControllerDeps {
  pi: ExtensionAPI
  /** Live pi session context (set by the entry point on every command/event). */
  ctx: () => ExtensionContext | undefined
  /** Pi session id — keys the per-session adx state file. */
  sessionId: () => string | undefined
  config: () => AdxConfig
  sessionModels: SessionModelSwitch
  notify: Notify
  /** Unattended pipeline: no interactive question tool, different badge. */
  autoMode: () => boolean
}

export interface ModeController {
  /** True while plan mode is on. */
  planMode: () => boolean
  /** True while spec mode is on. */
  specMode: () => boolean
  /** Spec file location pinned via `/adx-spec <path>` (relative to cwd). */
  specPath: () => string | undefined
  enterPlanMode: () => void
  exitPlanMode: (keepModel?: boolean) => Promise<void>
  enterSpecMode: (pathArg?: string) => void
  exitSpecMode: (keepModel?: boolean) => Promise<void>
  /** Exit whichever read-only mode is active — awaited before any launch. */
  exitReadOnlyModes: () => Promise<void>
  /** Clear in-memory mode state (a /new or fork session starts 100% clean). */
  reset: () => void
}

export function createModeController(deps: ModeControllerDeps): ModeController {
  const { pi } = deps
  let planMode = false
  let specMode = false
  let toolsBeforePlanMode: string[] | undefined
  let toolsBeforeSpecMode: string[] | undefined
  let specPath: string | undefined
  /** Latest pending mode-flag persist — launch paths await this chain. */
  let pendingModePersist: Promise<unknown> = Promise.resolve()

  function showBadge(badge: ModeBadgeSpec | undefined): void {
    if (deps.config().showWidget === false) badge = undefined
    const c = deps.ctx()
    if (c) setModeBadge(c, badge, deps.sessionId())
  }

  /** Persist a mode flag under the cross-process lock; returns the write
   *  promise so launch paths can await it (see exitReadOnlyModes). */
  function persist(
    fn: (state: { planMode?: boolean; specMode?: boolean; specPath?: string }) => void,
  ): Promise<void> {
    const c = deps.ctx()
    if (!c) return Promise.resolve()
    const sid = deps.sessionId() ?? c.sessionManager.getSessionId()
    const p = mutateState(c.cwd, sid, (state) => fn(state)).catch((err) => {
      // Best effort — the in-memory flag is authoritative — but never silent:
      // a failed persist means the mode would be lost on resume.
      process.emitWarning?.(
        `adx: mode flag persist failed — ${err instanceof Error ? err.message : String(err)}`,
      )
    })
    pendingModePersist = p
    return p
  }

  function persistPlanMode(on: boolean): Promise<void> {
    return persist((state) => {
      state.planMode = on
    })
  }

  function persistSpecMode(on: boolean, path?: string): Promise<void> {
    return persist((state) => {
      state.specMode = on
      state.specPath = on ? path : undefined
    })
  }

  function enterPlanMode(): void {
    if (planMode) return
    // Plan mode and spec mode are mutually exclusive read-only modes.
    // keepModel: enterPlanMode applies the "plan" role right after.
    if (specMode) void exitSpecMode(true)
    planMode = true
    toolsBeforePlanMode = pi.getActiveTools()
    let tools = activatePlanModeTools(pi.getActiveTools())
    // Auto mode is unattended: no interactive question tool.
    if (deps.autoMode()) tools = tools.filter((t) => t !== 'ask_user')
    pi.setActiveTools(tools)
    void persistPlanMode(true)
    showBadge(
      deps.autoMode()
        ? { mode: 'auto', detail: 'plan → build → verify → recap' }
        : {
            mode: 'plan',
            detail: 'read-only · /adx-approve to exit · /adx-run to start',
          },
    )
    // Config model for the planning roles (no-op when models.plan is unset).
    void deps.sessionModels.apply('plan', deps.config().models?.['plan'])
    deps.notify(
      'adx: plan mode ON (read-only). Propose acceptance criteria with flow_meta. Exit: /adx-approve or Ctrl+Alt+A.',
      'info',
    )
  }

  async function exitPlanMode(keepModel = false): Promise<void> {
    if (!planMode) return
    planMode = false
    pi.setActiveTools(getBuildModeTools(toolsBeforePlanMode ?? pi.getActiveTools()))
    toolsBeforePlanMode = undefined
    // Badge + notification run synchronously so a fire-and-forget plan↔spec
    // switch (enterSpecMode → void exitPlanMode) can't be clobbered by the
    // pending continuation after the new mode's badge is already set.
    showBadge(undefined)
    deps.notify('adx: plan mode OFF (build mode).', 'info')
    // Hand the session model back — unless the caller switches to a mode that
    // re-applies the same role immediately (plan↔spec switch).
    if (!keepModel) await deps.sessionModels.restore()
    // Last: the persist must land before any launch persist that follows
    // (exitReadOnlyModes / flow_plan_done await this function for that).
    await persistPlanMode(false)
  }

  function enterSpecMode(pathArg?: string): void {
    if (specMode) return
    // Spec mode and plan mode are mutually exclusive read-only modes.
    // keepModel: enterSpecMode applies the "plan" role right after.
    if (planMode) void exitPlanMode(true)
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
    void deps.sessionModels.apply('plan', deps.config().models?.['plan'])
    deps.notify(
      'adx: spec mode ON (read-only brainstorm/research). Explore, research, then call spec_write ONCE with the full spec markdown. Exit: /adx-approve or Ctrl+Alt+A.',
      'info',
    )
  }

  async function exitSpecMode(keepModel = false): Promise<void> {
    if (!specMode) return
    specMode = false
    pi.setActiveTools(getBuildModeTools(toolsBeforeSpecMode ?? pi.getActiveTools()))
    toolsBeforeSpecMode = undefined
    specPath = undefined
    // Badge + notification run synchronously (same reason as exitPlanMode).
    showBadge(undefined)
    deps.notify('adx: spec mode OFF (build mode).', 'info')
    if (!keepModel) await deps.sessionModels.restore()
    await persistSpecMode(false)
  }

  /**
   * Exit whichever read-only mode (plan/spec) is active — used before
   * launching a build. Awaited: the flag persists must land BEFORE the
   * executor's launch persist() (which loads then saves the state file),
   * or the executor would write back the stale planMode=true.
   */
  async function exitReadOnlyModes(): Promise<void> {
    if (specMode) await exitSpecMode()
    if (planMode) await exitPlanMode()
    // A fire-and-forget exit (e.g. the Ctrl+Alt+A shortcut) may still be
    // persisting planMode=false: await the pending persist so the launch's
    // loadState (which reads the file directly) cannot read it back stale
    // and write it over the flag.
    await pendingModePersist
  }

  /** Drop the mode state (and restore the build tool set) — /new or fork. */
  function reset(): void {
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
  }

  return {
    planMode: () => planMode,
    specMode: () => specMode,
    specPath: () => specPath,
    enterPlanMode,
    exitPlanMode,
    enterSpecMode,
    exitSpecMode,
    exitReadOnlyModes,
    reset,
  }
}
