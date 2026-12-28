/**
 * adx-workflow: the /adx-* command handlers.
 *
 * index.ts owns the wiring (which pi object each command is registered on, the
 * session state they read and write); this module owns what each command DOES.
 * Splitting them keeps the entry point a composition root and makes the
 * command behavior testable on its own.
 */

import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from '@earendil-works/pi-coding-agent'
import type { AdxExecutor } from './executor.js'
import type { ModeController } from './mode-controller.js'
import { clearFlowWidget } from './widgets.js'
import { specPathError } from './spec.js'
import type { AdxConfig } from './config.js'

export interface CommandDeps {
  pi: ExtensionAPI
  /** Bind the session context a command runs against (pi sets it per command). */
  setCtx: (c: ExtensionContext) => void
  config: () => AdxConfig
  /** Session id — keys the per-session state file the widgets read. */
  sessionId: () => string | undefined
  executor: AdxExecutor
  modes: ModeController
  /** The /adx-config handler (config-command.ts). */
  configCommand: (args: string, c: ExtensionCommandContext) => Promise<void>
  notify: (
    c: ExtensionContext | undefined,
    msg: string,
    level?: 'info' | 'warning' | 'error',
  ) => void
  /** Apply the config's skipReview default to launch args (explicit args win). */
  withConfigDefaults: (rawArgs: string) => string
  /** Report a rejected executor promise as a notification instead of a crash. */
  executorFail: (what: string, err: unknown, c: ExtensionContext) => void
}

export function registerCommands(deps: CommandDeps): void {
  const { pi, setCtx, notify, executor, modes } = deps

  pi.registerCommand('adx-plan', {
    description: 'Enter plan mode (read-only; planner proposes acceptance criteria)',
    handler: async (_args, c) => {
      setCtx(c)
      modes.enterPlanMode()
    },
  })

  pi.registerCommand('adx-spec', {
    description:
      'Enter spec mode (read-only brainstorming/research; writes a spec file, no build/verify/review). ' +
      'Optional .md path arg, e.g. /adx-spec SPEC.md (default: .pi/specs/<slug>.md)',
    handler: async (args, c) => {
      setCtx(c)
      if (modes.specMode()) {
        notify(c, 'adx: already in spec mode (exit with /adx-approve or Ctrl+Alt+A)')
        return
      }
      const raw = (args ?? '').trim()
      if (raw) {
        // The path must be a single token and a valid .md location inside the
        // project — refuse immediately, before the user spends a session on it.
        if (raw.includes(' ')) {
          notify(
            c,
            'adx: usage: /adx-spec <path.md> (a single .md path inside the project)',
            'warning',
          )
          return
        }
        const problem = specPathError(c.cwd, raw)
        if (problem) {
          notify(c, `adx: ${problem}`, 'warning')
          return
        }
      }
      if (modes.planMode()) await modes.exitPlanMode(true)
      modes.enterSpecMode(raw || undefined)
    },
  })

  // Approve the plan/spec: turn the plan/spec read-only mode off (build mode)
  // without launching a workflow.
  pi.registerCommand('adx-approve', {
    description:
      'Approve the plan/spec: switch to build mode (turn plan/spec mode off) without launching a workflow',
    handler: async (_args: string, c: ExtensionCommandContext) => {
      setCtx(c)
      if (modes.specMode()) await modes.exitSpecMode()
      else if (modes.planMode()) await modes.exitPlanMode()
      else notify(c, 'adx: already in build mode (plan mode is off)')
    },
  })

  // Generic launcher: switch to build mode and launch a workflow — the
  // configured default one, or an explicit workflow id as the first token.
  pi.registerCommand('adx-run', {
    description:
      'Switch to build mode and launch a workflow (default: the configured build one). Pass a workflow id as the first token, e.g. /adx-run pr-review pr_number=123',
    handler: async (args: string, c: ExtensionCommandContext) => {
      setCtx(c)
      if (executor.isActive()) {
        notify(
          c,
          'adx: a workflow run is already active — /adx-status to inspect it, /adx-cancel to abort it, then /adx-run again',
          'warning',
        )
        return
      }
      await modes.exitReadOnlyModes()
      // First bare token (no '=') names the workflow; the rest are key=value params.
      const tokens = (args ?? '').trim().split(/\s+/).filter(Boolean)
      const first = tokens[0]
      const hasWorkflowToken = first !== undefined && !first.includes('=')
      const workflow = hasWorkflowToken
        ? first
        : deps.config().defaultBuildWorkflow === 'build-verify'
          ? 'build-verify'
          : 'build'
      const params = hasWorkflowToken ? tokens.slice(1).join(' ') : tokens.join(' ')
      try {
        await executor.launch(
          workflow,
          c,
          workflow === 'build-verify' ? deps.withConfigDefaults(params) : params,
        )
      } catch (err) {
        deps.executorFail('launch', err, c)
      }
    },
  })

  pi.registerCommand('adx-status', {
    description: 'Show the current adx workflow state',
    handler: async (_args, c) => {
      setCtx(c)
      await executor.showStatus(c)
    },
  })

  pi.registerCommand('adx-resume', {
    description: 'Resume a blocked or waiting adx workflow',
    handler: async (_args, c) => {
      setCtx(c)
      try {
        await executor.resume(c)
      } catch (err) {
        deps.executorFail('resume', err, c)
      }
    },
  })

  pi.registerCommand('adx-cancel', {
    description: 'Cancel the current adx workflow run',
    handler: async (_args, c) => {
      setCtx(c)
      try {
        await executor.cancel(c)
      } catch (err) {
        deps.executorFail('cancel', err, c)
      }
      if (deps.config().showWidget !== false) clearFlowWidget(c, deps.sessionId())
    },
  })

  pi.registerCommand('adx-config', {
    description:
      'Open the adx config editor; "show" prints the effective config; "set <key>=<value> [project]" updates the config file',
    handler: async (args, c) => {
      setCtx(c)
      await deps.configCommand(args, c)
    },
  })
}
