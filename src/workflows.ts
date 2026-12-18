/**
 * adx-workflow: workflow loading.
 *
 * Precedence (project > user > default):
 * 1. `<cwd>/.pi/adx-workflows/{id}.workflow.json`  (project)
 * 2. `~/.pi/agent/workflows/{id}.workflow.json`    (user)
 * 3. Bundled `workflows/{id}.workflow.json` shipped with the extension
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { WorkflowDefinition } from './types.js'

/**
 * Bundled workflows live in <extension>/workflows (one up from src/).
 * `import.meta.url` is available under pi's jiti loader (same precedent as
 * subagent.ts) — resolve from this module's own location, never from cwd.
 */
function bundledWorkflowsDir(): string {
  return join(dirname(fileURLToPath(import.meta.url)), '..', 'workflows')
}

/** Warn once per path — a loadWorkflow happens on every launch/resume. */
const invalidWarned = new Set<string>()

function readWorkflowFile(path: string): WorkflowDefinition | undefined {
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch {
    if (!invalidWarned.has(path)) {
      invalidWarned.add(path)
      console.warn(`adx-workflow: cannot read workflow file "${path}"`)
    }
    return undefined
  }
  let def: WorkflowDefinition
  try {
    def = JSON.parse(raw) as WorkflowDefinition
  } catch {
    if (!invalidWarned.has(path)) {
      invalidWarned.add(path)
      console.warn(`adx-workflow: invalid JSON in workflow file "${path}"`)
    }
    return undefined
  }
  // Minimum validity: id set + non-empty steps
  if (!def?.metadata?.id || !Array.isArray(def.steps) || def.steps.length === 0) {
    if (!invalidWarned.has(path)) {
      invalidWarned.add(path)
      console.warn(`adx-workflow: invalid workflow (missing metadata.id or steps) in "${path}"`)
    }
    return undefined
  }
  return def
}

export function loadWorkflow(cwd: string, workflowId: string): WorkflowDefinition | undefined {
  const candidates: string[] = []

  // readdir order is filesystem-dependent — sort so the precedence within a
  // directory (later files win by metadata.id) stays deterministic.
  const listWorkflows = (dir: string): void => {
    if (!existsSync(dir)) return
    for (const f of readdirSync(dir).sort()) {
      if (f.endsWith('.workflow.json')) candidates.push(join(dir, f))
    }
  }

  // 1. project
  listWorkflows(join(cwd, '.pi', 'adx-workflows'))

  // 2. user
  listWorkflows(join(homedir(), '.pi', 'agent', 'workflows'))

  // 3. bundled (lowest precedence)
  listWorkflows(bundledWorkflowsDir())

  // Later entries (higher precedence) override earlier ones by metadata.id
  let found: WorkflowDefinition | undefined
  for (const candidate of candidates) {
    const def = readWorkflowFile(candidate)
    if (def && def.metadata.id === workflowId) found = def
  }
  return found
}

/** Parse "key=value key2=value2" launch args into a params record. */
export function parseLaunchParams(rawArgs?: string): Record<string, string> {
  const params: Record<string, string> = {}
  if (!rawArgs) return params
  for (const token of rawArgs.trim().split(/\s+/)) {
    const eq = token.indexOf('=')
    if (eq > 0) {
      params[token.slice(0, eq)] = token.slice(eq + 1)
    }
  }
  return params
}
