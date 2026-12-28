/**
 * Shared fakes for the adx-workflow test scripts: a recording ExtensionAPI and
 * a scriptable ExtensionContext (notify/select/editor/custom).
 *
 * The scripts load TypeScript through jiti exactly like pi does, so these fakes
 * exercise the real src/*.ts modules (extension entry point included) without
 * a pi install — the same trick CI uses via ADX_FLOW_JITI.
 */
import { fileURLToPath } from 'node:url'
import { createJitiFromPi } from './find-jiti.mjs'

const createJiti = createJitiFromPi()

/** Load a src/*.ts module (jiti, same loader as pi). */
export async function loadSrc(relativePath) {
  const jiti = createJiti(import.meta.url, { cache: false, interopDefault: true })
  const srcDir = fileURLToPath(new URL('../src/', import.meta.url))
  return jiti.import(new URL(relativePath, `file://${srcDir}`).href)
}

/** Identity theme — real interactive contexts always provide one. */
export const identityTheme = {
  fg: (_color, text) => text,
  bold: (text) => text,
  strikethrough: (text) => text,
}

/**
 * Recording ExtensionAPI. `pi.on` captures handlers so a test can drive an
 * event (session_start, tool_call, …) directly.
 */
export function fakePi(options = {}) {
  const registered = { tools: [], commands: new Map(), shortcuts: [], flags: [] }
  const handlers = new Map()
  let activeTools = options.activeTools ?? ['read', 'bash', 'edit', 'write']
  const pi = {
    registerTool: (tool) => registered.tools.push(tool.name),
    registerCommand: (name, def) => registered.commands.set(name, def),
    registerShortcut: (name, def) => registered.shortcuts.push({ name, def }),
    registerFlag: (name, def) => registered.flags.push({ name, def }),
    on: (event, handler) => {
      registered.events = registered.events ?? []
      registered.events.push(event)
      handlers.set(event, handler)
    },
    getActiveTools: () => [...activeTools],
    setActiveTools: (tools) => {
      activeTools = [...tools]
    },
    getFlag: (name) => options.flags?.[name],
    sendUserMessage: () => {},
    events: { on: () => {}, off: () => {}, emit: () => true },
  }
  return {
    pi,
    registered,
    /** Invoke a captured pi.on handler. */
    emit: (event, ...args) => handlers.get(event)?.(...args),
    hasHandler: (event) => handlers.has(event),
    activeTools: () => [...activeTools],
  }
}

/**
 * Scriptable ExtensionContext. `select` answers from `scripts` (each entry
 * consumes one call, in order); when the queue is empty it falls back to
 * `fallback(title, options)`.
 */
export function fakeCtx(options = {}) {
  const notes = []
  const selects = []
  const editorCalls = []
  const customCalls = []
  let widgets = 0
  const ctx = {
    cwd: options.cwd ?? process.cwd(),
    hasUI: options.hasUI ?? true,
    mode: options.mode ?? 'rpc',
    sessionManager: { getSessionId: () => options.sessionId ?? 'fake-session' },
    modelRegistry: options.modelRegistry ?? {
      getAvailable: () => [],
      find: () => undefined,
    },
    model: options.model,
    ui: {
      notify: (msg, level) => notes.push(`${level ?? 'info'}: ${msg}`),
      select: async (title, opts) => {
        selects.push({ title, options: [...opts] })
        const script = options.selectScript
        if (script && script.length > 0) {
          const answer = script.shift()
          return typeof answer === 'function' ? answer(title, opts) : answer
        }
        return options.fallback ? options.fallback(title, opts) : opts[0]
      },
      input: async (title, placeholder) => {
        const script = options.inputScript
        if (script && script.length > 0) return script.shift()
        return options.inputFallback ? options.inputFallback(title, placeholder) : undefined
      },
      editor: async (title, content) => {
        editorCalls.push({ title, content })
        const script = options.editorScript
        if (script && script.length > 0) return script.shift()
        return undefined
      },
      custom: async (factory) => {
        customCalls.push(factory)
        let result
        const done = (value) => {
          result = value
        }
        const component = factory({}, identityTheme, {}, done)
        if (options.customResolver) options.customResolver(component, done)
        return result
      },
      setWidget: () => {
        widgets += 1
      },
      setStatus: () => {},
      theme: identityTheme,
    },
  }
  return {
    ctx,
    notes,
    selects,
    editorCalls,
    customCalls,
    widgetWrites: () => widgets,
  }
}
