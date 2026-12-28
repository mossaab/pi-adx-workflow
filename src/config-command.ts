/**
 * adx-workflow: the /adx-config command.
 *
 * Three sub-commands, all sharing one effective-config view:
 * - bare `/adx-config` (or `edit`) → the interactive editor: pi's native
 *   SettingsList in a TUI session, a select-loop menu otherwise.
 * - `/adx-config show` → print the effective config with each key's origin.
 * - `/adx-config set <key>=<value> [project]` → one-shot write to a config file.
 *
 * Extracted from index.ts so the entry point stays an orchestration file; the
 * behavior is unchanged (index.ts only wires it to pi.registerCommand).
 */

import { relative } from 'node:path'
import type { ExtensionCommandContext, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { getSettingsListTheme } from '@earendil-works/pi-coding-agent'
import { SettingsList, type SettingItem } from '@earendil-works/pi-tui'
import type { AdxConfig } from './config.js'
import {
  DEFAULT_CONFIG,
  configValueOrigin,
  hasConfigFile,
  loadConfig,
  loadConfigLayers,
  projectConfigPath,
  readConfigRaw,
  setConfigValue,
  setModelRole,
  userConfigPath,
  validateConfigJson,
  writeConfigFile,
} from './config.js'
import { MODEL_ROLES, MODEL_ROLE_HINT, parseModelRef, type ModelRole } from './models.js'

/** One-line hint per SCALAR config key — /adx-config show + edit menu rows
 *  (the `models` map has its own per-role hints in models.ts). */
const CONFIG_KEY_HINT: Record<Exclude<keyof AdxConfig, 'models'>, string> = {
  defaultPlanMode: 'every new session starts in plan mode',
  showWidget: 'show the bottom flow/criteria widget',
  autoMode: 'unattended plan -> build -> verify -> recap (like --adx-auto)',
  skipReview: 'launch build-verify with skip_review=true by default',
  defaultBuildWorkflow: 'workflow /adx-run launches',
}

/** Shared "when does it apply" note after any config write. */
const CONFIG_APPLY_NOTE =
  'showWidget/skipReview/defaultBuildWorkflow apply now; plan/auto modes next session; models apply on next use'

/** Where a model role is set: project override > user override > default. */
function modelRoleOrigin(
  role: string,
  layers: { user: AdxConfig; project: AdxConfig },
): 'project' | 'user' | 'default' {
  if (layers.project.models?.[role] !== undefined) return 'project'
  if (layers.user.models?.[role] !== undefined) return 'user'
  return 'default'
}

type Notify = (msg: string, level?: 'info' | 'warning' | 'error') => void

export interface ConfigCommandDeps {
  /** Refresh the entry point's in-memory config after a write. */
  reload: (cwd: string) => void
  /** Live config — read on every use; DEFAULT_CONFIG is merged in for the view. */
  effective: () => AdxConfig
}

/** Build the /adx-config handler. */
export function createConfigCommandHandler(
  deps: ConfigCommandDeps,
): (args: string, c: ExtensionCommandContext) => Promise<void> {
  return async (args: string, c: ExtensionCommandContext) => {
    const raw = (args ?? '').trim()
    const keys = Object.keys(DEFAULT_CONFIG) as Exclude<keyof AdxConfig, 'models'>[]
    const toValue = (v: string): boolean | string =>
      v === 'true' ? true : v === 'false' ? false : v
    /** Effective view: user/project config over the built-in defaults. */
    const effectiveOf = (cfg: AdxConfig) => ({ ...DEFAULT_CONFIG, ...cfg })
    let effective = effectiveOf(deps.effective())
    const notify: Notify = (m, l) => c.ui.notify(m, l ?? 'info')
    /** After any write: refresh the in-memory config and the effective view. */
    const reload = (): void => {
      deps.reload(c.cwd)
      effective = effectiveOf(deps.effective())
    }

    // ------------------------------------------------------------------ menu
    if (raw === 'edit' || raw === '') {
      if (!c.hasUI) {
        notify(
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
        notify('adx config: cancelled', 'info')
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
          notify(`adx config: not written — ${parsed.error}`, 'warning')
          return false
        }
        if (parsed.unknownKeys.length > 0) {
          notify(
            `adx config: unknown key(s) kept but ignored: ${parsed.unknownKeys.join(', ')} (valid: ${keys.join(', ')}; models.${MODEL_ROLES.join('/')})`,
            'warning',
          )
        }
        if (!writeConfigFile(c.cwd, scope, parsed.data)) {
          notify(`adx config: could not write ${scopeShown} (read-only fs?)`, 'error')
          return false
        }
        reload()
        notify(`adx: ${scope} config file rewritten from the raw editor`, 'info')
        return true
      }

      if (c.mode === 'tui') {
        await editInTui(
          c,
          keys,
          scope,
          scopeShown,
          changes,
          editRawJson,
          reload,
          notify,
          () => effective,
        )
      } else {
        await editInDialog(
          c,
          keys,
          scope,
          scopeShown,
          changes,
          editRawJson,
          reload,
          notify,
          () => effective,
        )
      }

      if (changes.length > 0) {
        const detail =
          changes.length <= 5 ? ` (${changes.join(', ')})` : ` (${changes.length} changes)`
        notify(`adx: ${scope} config updated${detail} — ${CONFIG_APPLY_NOTE}`, 'info')
      } else {
        notify('adx config: no changes', 'info')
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
        notify('usage: /adx-config set <key>=<value> [project]', 'warning')
        return
      }
      const key = body.slice(0, eq).trim()
      const valRaw = body.slice(eq + 1).trim()
      // Model roles are dotted keys: set models.verify=provider/model (empty
      // value clears the role) — kept out of the scalar DEFAULT_CONFIG keys.
      if (key.startsWith('models.')) {
        const role = key.slice('models.'.length)
        if (!(MODEL_ROLES as readonly string[]).includes(role)) {
          notify(`adx: unknown model role "${role}" (valid: ${MODEL_ROLES.join(', ')})`, 'warning')
          return
        }
        if (valRaw && !parseModelRef(valRaw)) {
          notify(`adx: model must be "provider/model-id" (got "${valRaw}")`, 'warning')
          return
        }
        setModelRole(c.cwd, role, valRaw || undefined, scope)
        reload()
        notify(
          `adx: ${scope} config updated (models.${role}=${valRaw || '(cleared)'}) — model choices apply on next use`,
          'info',
        )
        return
      }
      const allowed = Object.keys(DEFAULT_CONFIG) as Exclude<keyof AdxConfig, 'models'>[]
      if (!allowed.includes(key as Exclude<keyof AdxConfig, 'models'>)) {
        notify(`adx: unknown config key "${key}" (valid: ${allowed.join(', ')})`, 'warning')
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
        notify(`adx: "${key}" must be true or false (got "${valRaw}")`, 'warning')
        return
      }
      if (key === 'defaultBuildWorkflow' && value !== 'build' && value !== 'build-verify') {
        notify(
          `adx: "defaultBuildWorkflow" must be "build" or "build-verify" (got "${valRaw}")`,
          'warning',
        )
        return
      }
      setConfigValue(c.cwd, key as keyof AdxConfig, value, scope)
      reload()
      notify(
        `adx: ${scope} config updated (${key}=${String(value)}) — ${CONFIG_APPLY_NOTE}`,
        'info',
      )
      return
    }

    // ------------------------------------------------------------------ show (bare / show)
    if (raw !== '' && raw !== 'show') {
      notify(
        'usage: /adx-config [show | set <key>=<value> [project]] — bare /adx-config opens the editor',
        'warning',
      )
      return
    }
    const layers = loadConfigLayers(c.cwd)
    const pad = Math.max(...keys.map((k) => k.length))
    const projRel = relative(c.cwd, projectConfigPath(c.cwd))
    notify(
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
  }
}

/** Unique, sorted "provider/model-id" references from pi's model registry. */
function registryModelRefs(c: ExtensionContext): string[] {
  const seen = new Set<string>()
  return c.modelRegistry
    .getAvailable()
    .filter((m) => !m.type || m.type === 'chat')
    .map((m) => `${m.provider}/${m.id}`)
    .filter((k) => {
      if (seen.has(k)) return false
      seen.add(k)
      return true
    })
    .sort((a, b) => a.localeCompare(b))
}

/** Native settings editor (pi's own /settings UX via SettingsList): the cursor
 *  STAYS on the row, Enter/Space flips the value in place, model rows open a
 *  searchable picker (Esc in it = back to the menu), Esc exits. Every change
 *  writes immediately. */
async function editInTui(
  c: ExtensionCommandContext,
  keys: Exclude<keyof AdxConfig, 'models'>[],
  scope: 'user' | 'project',
  scopeShown: string,
  changes: string[],
  editRawJson: () => Promise<boolean>,
  reload: () => void,
  notify: Notify,
  effective: () => AdxConfig,
): Promise<void> {
  /** Searchable model picker submenu: default ✓ + registry list. */
  const modelPicker = (
    role: ModelRole,
    current: string,
    pick: (value?: string) => void,
  ): SettingsList => {
    const items: SettingItem[] = [
      {
        id: '__default',
        label: `${current === '(default)' ? '✓ ' : '  '} (default — session/flow default)`,
        currentValue: '(default)',
        values: ['(default)'],
      },
      ...registryModelRefs(c).map((k) => ({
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
      const current = effective()
      const items: SettingItem[] = keys.map((k) => ({
        id: k,
        label: k,
        description: `${CONFIG_KEY_HINT[k]}  (from: ${configValueOrigin(k, layers)})`,
        currentValue: String(current[k]),
        values: k === 'defaultBuildWorkflow' ? ['build', 'build-verify'] : ['true', 'false'],
      }))
      for (const r of MODEL_ROLES) {
        items.push({
          id: `model:${r}`,
          label: `${r} model`,
          description: `${MODEL_ROLE_HINT[r]}  (from: ${modelRoleOrigin(r, layers)})`,
          currentValue: current.models?.[r] ?? '(default)',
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
            notify(`adx: ${scope} config: models.${role}=${value}`, 'info')
            return
          }
          setConfigValue(
            c.cwd,
            id as Exclude<keyof AdxConfig, 'models'>,
            value === 'true' ? true : value === 'false' ? false : value,
            scope,
          )
          reload()
          changes.push(`${id}=${value}`)
          notify(`adx: ${scope} config: ${id}=${value}`, 'info')
        },
        () => done({ raw: false }),
      )
    })
    if (!exit.raw) break
    if (await editRawJson()) changes.push('raw JSON')
    // reopen the editor after the raw-JSON round trip
  }
}

/** Non-TUI dialog fallback (rpc): select-loop menu, each pick writes
 *  immediately. Each row shows the key hint plus where the effective value
 *  comes from (project/user override vs built-in default). */
async function editInDialog(
  c: ExtensionCommandContext,
  keys: Exclude<keyof AdxConfig, 'models'>[],
  scope: 'user' | 'project',
  scopeShown: string,
  changes: string[],
  editRawJson: () => Promise<boolean>,
  reload: () => void,
  notify: Notify,
  effective: () => AdxConfig,
): Promise<void> {
  const RAW = 'Edit raw JSON…'
  const DONE = 'Done'
  /** Sub-menu to pick a role's model: default | registry list | custom. */
  const pickModel = async (role: ModelRole): Promise<boolean> => {
    const RESET = '(default — session/flow default)'
    const CUSTOM = 'Enter custom…'
    const list = registryModelRefs(c)
    let choice = await c.ui.select(
      `adx config — ${scope}: ${role} model (current: ${effective().models?.[role] ?? '(default)'})`,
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
      notify(`adx: ${scope} config: models.${role} cleared`, 'info')
      return true
    }
    const ref = parseModelRef(choice)
    if (!ref) {
      notify(`adx: "${choice}" is not a provider/model-id reference — not set`, 'warning')
      return false
    }
    if (!c.modelRegistry.find(ref.provider, ref.id)) {
      notify(
        `adx: model "${choice}" is not in the registry — saved anyway (checked again at use time)`,
        'warning',
      )
    }
    setModelRole(c.cwd, role, choice, scope)
    notify(`adx: ${scope} config: models.${role}=${choice}`, 'info')
    return true
  }
  while (true) {
    const layers = loadConfigLayers(c.cwd)
    const current = effective()
    const rows = keys.map(
      (k) =>
        `${k} = ${String(current[k])}  —  ${CONFIG_KEY_HINT[k]}  (${configValueOrigin(k, layers)})`,
    )
    const modelRows = MODEL_ROLES.map(
      (r) => `${r} model = ${current.models?.[r] ?? '(default)'}  —  ${MODEL_ROLE_HINT[r]}`,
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
    const currentValue = current[key]
    const value: boolean | string =
      key === 'defaultBuildWorkflow'
        ? currentValue === 'build'
          ? 'build-verify'
          : 'build'
        : !currentValue
    setConfigValue(c.cwd, key, value, scope)
    reload()
    changes.push(`${key}=${String(value)}`)
    notify(`adx: ${scope} config: ${key}=${String(value)}`, 'info')
  }
}
