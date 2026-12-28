/**
 * adx-workflow: per-role model selection (config `models` key).
 *
 * Roles:
 * - plan    → plan/spec mode (parent session, switched live)
 * - build   → agent steps with agentId "builder": build, finalize, summarize…
 *             (parent session, switched live)
 * - verify  → the adx-verifier `pi -p` child
 * - review  → the adx-code-reviewer `pi -p` child
 * - flow    → fallback for every flow child (config equivalent of ADX_FLOW_MODEL)
 *
 * Child precedence: step `"model"` (workflow JSON) > models[role] > models.flow
 * > ADX_FLOW_MODEL env > user default (the last step happens in subagent.ts).
 */

import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'

/** The session-model type pi.setModel accepts (avoids importing Model from pi-ai). */
type ChatModel = Parameters<ExtensionAPI['setModel']>[0]

export const MODEL_ROLES = ['plan', 'build', 'verify', 'review', 'flow'] as const
export type ModelRole = (typeof MODEL_ROLES)[number]

export const MODEL_ROLE_HINT: Record<ModelRole, string> = {
  plan: 'model for plan/spec mode (session)',
  build: 'model for builder steps: build/finalize/summarize (session)',
  verify: 'model for the verify sub-agent',
  review: 'model for the code-review sub-agent',
  flow: 'fallback model for all flow sub-agents',
}

/** "provider/model-id" → parts (undefined when malformed). */
export function parseModelRef(ref: string): { provider: string; id: string } | undefined {
  const i = ref.indexOf('/')
  if (i <= 0 || i === ref.length - 1) return undefined
  return { provider: ref.slice(0, i), id: ref.slice(i + 1) }
}

export function modelKey(m: { provider: string; id: string }): string {
  return `${m.provider}/${m.id}`
}

/** Model role of a sub_agent step, from its runtime-registered agent name. */
export function subAgentRole(subAgentType: string): 'verify' | 'review' | 'flow' {
  if (subAgentType === 'adx-verifier') return 'verify'
  if (subAgentType === 'adx-code-reviewer') return 'review'
  return 'flow'
}

/**
 * Child-model precedence: workflow step `"model"` > config models[role] >
 * config models.flow. undefined = fall through to ADX_FLOW_MODEL / user
 * default (resolved in subagent.ts).
 */
export function resolveChildModel(
  stepModel: string | undefined,
  role: ModelRole,
  models: Record<string, string> | undefined,
): string | undefined {
  return stepModel ?? models?.[role] ?? (role !== 'flow' ? models?.['flow'] : undefined)
}

/**
 * Live model switching for steps that run IN the parent session (plan/spec
 * mode, builder steps). Remembers the model active before the first apply()
 * and restores it when adx is done — unless the user picked a model
 * themselves meanwhile (pi's `model_select` event), in which case the user's
 * choice wins and the memory is dropped.
 */
export class SessionModelSwitch {
  /** Model to restore; set on the first apply() of a chain, cleared on restore. */
  private saved: ChatModel | undefined
  /** Key of the model we last applied/restored — identifies OUR model_select events. */
  private lastOwnKey: string | undefined
  private readonly deps: {
    pi: ExtensionAPI
    ctx: () => ExtensionContext | undefined
    notify: (msg: string, level?: 'info' | 'warning' | 'error') => void
  }

  constructor(deps: SessionModelSwitch['deps']) {
    this.deps = deps
  }

  /** Wire to pi.on('model_select'): a selection that is not ours = the user took over. */
  onModelSelect(model: { provider: string; id: string }): void {
    if (!this.saved) return
    if (modelKey(model) === this.lastOwnKey) return
    // The user chose a model themselves: keep it, never restore over it.
    this.saved = undefined
  }

  /** Switch the session to provider/model for a role (no-op when unset/unknown/current). */
  async apply(role: ModelRole, providerModel: string | undefined): Promise<void> {
    if (!providerModel) return
    const c = this.deps.ctx()
    if (!c) return
    if (c.model && modelKey(c.model) === providerModel) return // already on it
    const ref = parseModelRef(providerModel)
    if (!ref) {
      this.deps.notify(
        `adx: ${role} model "${providerModel}" is not a provider/model-id reference — ignored`,
        'warning',
      )
      return
    }
    const found = c.modelRegistry.find(ref.provider, ref.id)
    if (!found) {
      this.deps.notify(
        `adx: ${role} model "${providerModel}" not found in the model registry — ignored`,
        'warning',
      )
      return
    }
    const firstOfChain = this.saved === undefined
    if (firstOfChain) this.saved = c.model
    this.lastOwnKey = providerModel
    const ok = await this.deps.pi.setModel(found)
    if (ok) {
      this.deps.notify(`adx: ${role} model → ${providerModel}`, 'info')
    } else {
      this.deps.notify(
        `adx: ${role} model → ${providerModel} failed (provider not authenticated)`,
        'warning',
      )
      // Nothing ever switched in this chain: drop the memory so restore stays a no-op.
      if (firstOfChain) {
        this.saved = undefined
        this.lastOwnKey = undefined
      }
    }
  }

  /** Restore the pre-adx model when we still own the switch. */
  async restore(): Promise<void> {
    const saved = this.saved
    this.saved = undefined
    if (!saved) return
    this.lastOwnKey = modelKey(saved)
    const ok = await this.deps.pi.setModel(saved)
    if (ok) this.deps.notify(`adx: session model restored (${this.lastOwnKey})`, 'info')
  }

  /** Forget the tracked model without touching the session. */
  reset(): void {
    this.saved = undefined
    this.lastOwnKey = undefined
  }
}
