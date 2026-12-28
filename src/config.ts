/**
 * adx-workflow: user/project configuration.
 *
 * Precedence (project > user):
 * 1. `<cwd>/.pi/adx-workflow.json`    (project)
 * 2. `~/.pi/agent/adx-workflow.json`  (user)
 *
 * All keys are optional; missing keys keep the built-in defaults. Unknown keys
 * are ignored (forward compatibility).
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { MODEL_ROLES } from './models.js'

export interface AdxConfig {
  /** Enter plan mode automatically at session start (default: false) */
  defaultPlanMode?: boolean
  /** Show the bottom flow/criteria widget (default: true) */
  showWidget?: boolean
  /** Unattended pipeline, same as the `--adx-auto` CLI flag (default: false).
   *  The CLI flag wins when passed. */
  autoMode?: boolean
  /** Default `skip_review=true` when launching the build-verify pipeline
   *  (picker + /adx-run build-verify), unless the caller already set it
   *  (default: false) */
  skipReview?: boolean
  /** Workflow launched by /adx-run (default: "build") */
  defaultBuildWorkflow?: 'build' | 'build-verify'
  /** Per-role model overrides ("provider/model-id"). Roles: plan/build switch
   *  the parent session live; verify/review/flow select the `pi -p` child's
   *  model (precedence: workflow step "model" > role > flow > ADX_FLOW_MODEL). */
  models?: Record<string, string>
}

function readConfigFile(path: string): AdxConfig {
  try {
    if (!existsSync(path)) return {}
    const raw = JSON.parse(readFileSync(path, 'utf8'))
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as AdxConfig) : {}
  } catch {
    // Malformed config must never break the extension: fall back to defaults.
    return {}
  }
}

/** Raw per-scope config layers (project overrides user per key). */
export function loadConfigLayers(cwd: string): {
  user: AdxConfig
  project: AdxConfig
} {
  return {
    user: readConfigFile(userConfigPath()),
    project: readConfigFile(projectConfigPath(cwd)),
  }
}

export function loadConfig(cwd: string): AdxConfig {
  const { user, project } = loadConfigLayers(cwd)
  return { ...user, ...project }
}

/** Where an effective value comes from: project override > user override > built-in default. */
export function configValueOrigin(
  key: keyof AdxConfig,
  layers: { user: AdxConfig; project: AdxConfig },
): 'project' | 'user' | 'default' {
  if (key in layers.project) return 'project'
  if (key in layers.user) return 'user'
  return 'default'
}

/** Whether a scope's config file exists (for /adx-config show's "(absent)" marker). */
export function hasConfigFile(cwd: string, scope: 'user' | 'project'): boolean {
  return existsSync(scope === 'project' ? projectConfigPath(cwd) : userConfigPath())
}

// ============================================================================
// Paths + dynamic management (auto-create on first run, /adx-config set …)
// ============================================================================

/**
 * Built-in defaults for the scalar keys. `models` is deliberately absent:
 * unset = empty map, and it must not appear in the boolean rows of
 * Object.keys(DEFAULT_CONFIG) (edit-menu rows, set-validation).
 */
export const DEFAULT_CONFIG: Required<Omit<AdxConfig, 'models'>> = {
  defaultPlanMode: false,
  showWidget: true,
  autoMode: false,
  skipReview: false,
  defaultBuildWorkflow: 'build',
}

export function userConfigPath(): string {
  return join(homedir(), '.pi', 'agent', 'adx-workflow.json')
}

export function projectConfigPath(cwd: string): string {
  return join(cwd, '.pi', 'adx-workflow.json')
}

/**
 * First-run: create the user config file with the defaults so the user has a
 * ready-to-edit file. Returns the created path, or undefined (already exists /
 * write failed). Project files are never auto-created (repo pollution).
 */
export function ensureUserConfig(): string | undefined {
  const path = userConfigPath()
  if (existsSync(path)) return undefined
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, `${JSON.stringify(DEFAULT_CONFIG, null, 2)}\n`)
    return path
  } catch {
    return undefined
  }
}

/** Update one key in the user (default) or project config file. */
export function setConfigValue(
  cwd: string,
  key: keyof AdxConfig,
  value: unknown,
  scope: 'user' | 'project' = 'user',
): AdxConfig {
  const path = scope === 'project' ? projectConfigPath(cwd) : userConfigPath()
  let current: AdxConfig = {}
  if (existsSync(path)) current = readConfigFile(path)
  ;(current as Record<string, unknown>)[key] = value
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, `${JSON.stringify(current, null, 2)}\n`)
  } catch {
    /* read-only fs: the in-memory value still applies for this session */
  }
  return { ...DEFAULT_CONFIG, ...current } as AdxConfig
}

// ============================================================================
// Raw-JSON editing (/adx-config edit → "Edit raw JSON")
// ============================================================================

/**
 * Set/clear one role in the scope's `models` map (the whole `models` key is
 * removed when the map becomes empty). `value` undefined/empty clears it.
 */
export function setModelRole(
  cwd: string,
  role: string,
  value: string | undefined,
  scope: 'user' | 'project',
): void {
  const path = scope === 'project' ? projectConfigPath(cwd) : userConfigPath()
  const current: AdxConfig = existsSync(path) ? readConfigFile(path) : {}
  const models = { ...(current.models ?? {}) }
  if (value === undefined || value === '') delete models[role]
  else models[role] = value
  if (Object.keys(models).length > 0) current.models = models
  else delete current.models
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, `${JSON.stringify(current, null, 2)}\n`)
  } catch {
    /* read-only fs: like setConfigValue, the in-memory value still applies */
  }
}

/** Raw text of a scope's config file, or '{}' when absent (editor prefill). */
export function readConfigRaw(cwd: string, scope: 'user' | 'project'): string {
  const path = scope === 'project' ? projectConfigPath(cwd) : userConfigPath()
  try {
    return existsSync(path) ? readFileSync(path, 'utf8') : '{}\n'
  } catch {
    return '{}\n'
  }
}

/**
 * Validate editor content before writing a config file: parses, requires a
 * plain object, and type-checks known keys (booleans true/false, the workflow
 * enum). Unknown keys are tolerated (forward compatibility) but reported.
 */
export function validateConfigJson(
  raw: string,
): { ok: true; data: AdxConfig; unknownKeys: string[] } | { ok: false; error: string } {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    return {
      ok: false,
      error: `invalid JSON (${err instanceof Error ? err.message : String(err)})`,
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'expected a JSON object of config keys' }
  }
  const data = parsed as Record<string, unknown>
  const unknownKeys: string[] = []
  for (const [key, value] of Object.entries(data)) {
    if (key === 'models') {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return {
          ok: false,
          error: '"models" must be an object of role → "provider/model-id"',
        }
      }
      for (const [role, ref] of Object.entries(value as Record<string, unknown>)) {
        if (typeof ref !== 'string' || !ref) {
          return {
            ok: false,
            error: `"models.${role}" must be a non-empty "provider/model-id" string`,
          }
        }
        if (!(MODEL_ROLES as readonly string[]).includes(role)) unknownKeys.push(`models.${role}`)
      }
      continue
    }
    if (!(key in DEFAULT_CONFIG)) {
      unknownKeys.push(key)
      continue
    }
    if (key === 'defaultBuildWorkflow') {
      if (value !== 'build' && value !== 'build-verify') {
        return {
          ok: false,
          error: `"defaultBuildWorkflow" must be "build" or "build-verify" (got ${JSON.stringify(value)})`,
        }
      }
    } else if (typeof value !== 'boolean') {
      return {
        ok: false,
        error: `"${key}" must be true or false (got ${JSON.stringify(value)})`,
      }
    }
  }
  return { ok: true, data: data as AdxConfig, unknownKeys }
}

/** Overwrite a scope's config file with the given object (raw editor). False when not writable. */
export function writeConfigFile(cwd: string, scope: 'user' | 'project', data: AdxConfig): boolean {
  const path = scope === 'project' ? projectConfigPath(cwd) : userConfigPath()
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`)
    return true
  } catch {
    return false
  }
}
