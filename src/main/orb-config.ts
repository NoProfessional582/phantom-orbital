import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'

// orb.config.json (gitignored) picks the persona pack, the user and the AI harness.
// orb.config.example.json documents every field. Everything here is local and
// read only in Electron main; API keys are referenced, never stored in the file.

export interface PersonaVoice { model: string; lengthScale: number; noiseScale: number; noiseW: number; volume: number }
/** Built-in lines the persona shows or says; {{name}} and {{user}} are filled in. */
export interface PersonaMessages { stillWorking: string; usingTools: string; backgroundDone: string; voicePreview: string }
export interface Persona { name: string; wakePhrase: string; personality: string; voice: PersonaVoice; fillers: string[]; progress: string[]; tools: string[]; messages: PersonaMessages }
export type CliHarnessConfig = ({ type: 'claude-code' } | { type: 'codex' }) & {
  command: string
  model?: string
  workspace?: string
  sendPersonality: boolean
}
export type HarnessConfig =
  | { type: 'hermes'; endpoint?: string; home?: string; profile?: string }
  | { type: 'openai'; endpoint: string; model: string; apiKeyEnv?: string; apiKeyFile?: string; sendPersonality: boolean }
  | { type: 'antigravity'; command: string; model: string; effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max'; mode: 'default' | 'accept-edits' | 'auto' | 'plan'; workspace?: string; sendPersonality: boolean }
  | CliHarnessConfig
export type BackendSelection = { type: HarnessConfig['type']; model?: string }
export type BackendOption = BackendSelection & { models: string[] }
interface BackendConfig { harness: HarnessConfig; backendOptions: BackendOption[] }
export interface OrbConfig extends BackendConfig { user: { name: string }; persona: Persona; speakerFilter: boolean }

const MODEL_PRESETS: Record<HarnessConfig['type'], readonly string[]> = {
  antigravity: ['gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.8-flash-low'],
  'claude-code': ['sonnet', 'opus', 'haiku'],
  codex: ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra'],
  hermes: [],
  openai: []
}
const BACKEND_TYPES = Object.keys(MODEL_PRESETS) as HarnessConfig['type'][]

export const DEFAULT_MESSAGES: PersonaMessages = {
  stillWorking: 'Still working on it…',
  usingTools: 'Using tools…',
  backgroundDone: '{{name}} finished a background task',
  voicePreview: 'Hello {{user}}. I am {{name}}, speaking locally on this computer.'
}

export const DEFAULT_VOICE: PersonaVoice = { model: 'en_US-amy-medium', lengthScale: 0.7, noiseScale: 0.5, noiseW: 0.8, volume: 0.65 }

function fail(message: string): never { throw new Error(`orb.config: ${message}`) }
function text(value: unknown, field: string, max: number, fallback?: string): string {
  if (value === undefined && fallback !== undefined) return fallback
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\r\n\0]/.test(value)) fail(`${field} must be a short single-line string`)
  return value.trim()
}
function number(value: unknown, field: string, min: number, max: number, fallback: number): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) fail(`${field} must be a number from ${min} to ${max}`)
  return value
}
function object(value: unknown, field: string): Record<string, unknown> {
  if (value === undefined) return {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${field} must be an object`)
  return value as Record<string, unknown>
}
function readJson(path: string, field: string): Record<string, unknown> {
  try { return object(JSON.parse(readFileSync(path, 'utf8').replace(/^﻿/, '')), field) }
  catch (error) { throw error instanceof Error && error.message.startsWith('orb.config') ? error : new Error(`orb.config: cannot read ${field} (${path})`) }
}

/** Wake phrases must be plain English words the keyword model can spell. */
export function validWakePhrase(value: string): boolean {
  return /^[A-Za-z]+(?:[ '-][A-Za-z]+){1,3}$/.test(value)
}

export function loadPersona(dir: string): Persona {
  const raw = readJson(join(dir, 'persona.json'), 'persona.json')
  const name = text(raw.name, 'persona name', 40)
  const wakePhrase = text(raw.wakePhrase, 'wakePhrase', 40)
  if (!validWakePhrase(wakePhrase)) fail('wakePhrase must be 2–4 plain words, e.g. "Hey Nova"')
  const voiceRaw = object(raw.voice, 'voice')
  const model = text(voiceRaw.model, 'voice.model', 80, DEFAULT_VOICE.model)
  if (!/^[a-z]{2,3}_[A-Z]{2}-[a-z0-9_]+-(?:x_low|low|medium|high)$/.test(model)) fail('voice.model must be a Piper voice id such as en_US-amy-medium')
  const voice: PersonaVoice = {
    model,
    lengthScale: number(voiceRaw.lengthScale, 'voice.lengthScale', 0.3, 2, DEFAULT_VOICE.lengthScale),
    noiseScale: number(voiceRaw.noiseScale, 'voice.noiseScale', 0, 1.5, DEFAULT_VOICE.noiseScale),
    noiseW: number(voiceRaw.noiseW, 'voice.noiseW', 0, 1.5, DEFAULT_VOICE.noiseW),
    volume: number(voiceRaw.volume, 'voice.volume', 0.05, 1, DEFAULT_VOICE.volume)
  }
  // fillers: said when a voice request is captured. progress: said when a reply goes quiet for a while.
  // tools: said once when a tool is still delaying the reply a few seconds after it starts.
  const lines = (field: 'fillers' | 'progress' | 'tools') => {
    const value = raw[field]
    if (value !== undefined && (!Array.isArray(value) || value.length > 40)) fail(`${field} must be a list of at most 40 short lines`)
    return ((value as unknown[] | undefined) ?? []).map((line, i) => text(line, `${field}[${i}]`, 80))
  }
  const fillers = lines('fillers'), progress = lines('progress'), tools = lines('tools')
  const messagesRaw = object(raw.messages, 'messages')
  const messages = Object.fromEntries((Object.keys(DEFAULT_MESSAGES) as (keyof PersonaMessages)[])
    .map(key => [key, text(messagesRaw[key], `messages.${key}`, 160, DEFAULT_MESSAGES[key])])) as unknown as PersonaMessages
  let personality = ''
  const personalityPath = join(dir, 'personality.md')
  if (existsSync(personalityPath)) personality = readFileSync(personalityPath, 'utf8').replace(/^﻿/, '').trim()
  if (personality.length > 20_000) fail('personality.md must be under 20,000 characters')
  return { name, wakePhrase, personality, voice, fillers, progress, tools, messages }
}

function modelName(type: HarnessConfig['type'], value: unknown): string {
  const model = text(value, 'harness.model', type === 'antigravity' ? 100 : 200)
  if (type === 'antigravity' && !/^[A-Za-z0-9._-]+$/.test(model)) fail('harness.model may contain only letters, digits, ., _ and -')
  if ((type === 'claude-code' || type === 'codex') && !/^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$/.test(model)) fail('harness.model must be a model name or identifier')
  return model
}

function harness(raw: Record<string, unknown>): HarnessConfig {
  const type = raw.type ?? 'hermes'
  if (type === 'hermes') {
    const profile = raw.profile === undefined ? undefined : text(raw.profile, 'harness.profile', 64)
    if (profile !== undefined && !/^[A-Za-z0-9_-]+$/.test(profile)) fail('harness.profile may contain only letters, digits, _ and -')
    return {
      type, profile,
      endpoint: raw.endpoint === undefined ? undefined : text(raw.endpoint, 'harness.endpoint', 300),
      home: raw.home === undefined ? undefined : text(raw.home, 'harness.home', 300)
    }
  }
  if (type === 'openai') {
    if (raw.apiKey !== undefined) fail('put the key in an environment variable (apiKeyEnv) or a file (apiKeyFile), not in orb.config.json')
    return {
      type,
      endpoint: text(raw.endpoint, 'harness.endpoint', 300),
      model: modelName(type, raw.model),
      apiKeyEnv: raw.apiKeyEnv === undefined ? undefined : text(raw.apiKeyEnv, 'harness.apiKeyEnv', 100),
      apiKeyFile: raw.apiKeyFile === undefined ? undefined : text(raw.apiKeyFile, 'harness.apiKeyFile', 300),
      sendPersonality: raw.sendPersonality === undefined ? true : raw.sendPersonality === true
    }
  }
  if (type === 'antigravity') {
    const command = text(raw.command, 'harness.command', 300, 'agy')
    if (/\.(?:cmd|bat)$/i.test(command)) fail('harness.command cannot be a .cmd or .bat shim; point it at agy or agy.exe')
    const model = raw.model === undefined ? 'gemini-4-hydrogen' : modelName(type, raw.model)
    const effortValues = ['low', 'medium', 'high', 'xhigh', 'max'] as const
    let effort: typeof effortValues[number] | undefined
    if (raw.effort === undefined) effort = raw.model === undefined ? 'medium' : undefined
    else if (typeof raw.effort === 'string' && (effortValues as readonly string[]).includes(raw.effort)) effort = raw.effort as typeof effortValues[number]
    else fail('harness.effort must be low, medium, high, xhigh or max')
    const modeValues = ['default', 'accept-edits', 'auto', 'plan'] as const
    const mode = raw.mode === undefined ? 'auto' : raw.mode
    if (typeof mode !== 'string' || !(modeValues as readonly string[]).includes(mode)) fail('harness.mode must be default, accept-edits, auto or plan')
    return {
      type,
      command,
      model,
      effort,
      mode: mode as typeof modeValues[number],
      workspace: raw.workspace === undefined ? undefined : text(raw.workspace, 'harness.workspace', 300),
      sendPersonality: raw.sendPersonality === undefined ? true : raw.sendPersonality === true
    }
  }
  if (type === 'claude-code' || type === 'codex') {
    const executable = type === 'claude-code' ? 'claude' : 'codex'
    const command = text(raw.command, 'harness.command', 300, executable)
    if (/\.(?:cmd|bat)$/i.test(command)) fail(`harness.command cannot be a .cmd or .bat shim. Use ${executable} or ${executable}.exe.`)
    const model = raw.model === undefined ? undefined : modelName(type, raw.model)
    if (raw.sendPersonality !== undefined && typeof raw.sendPersonality !== 'boolean') fail('harness.sendPersonality must be true or false')
    return {
      type, command, model,
      workspace: raw.workspace === undefined ? undefined : text(raw.workspace, 'harness.workspace', 300),
      sendPersonality: raw.sendPersonality !== false
    }
  }
  fail('harness.type must be "hermes", "openai", "antigravity", "claude-code" or "codex"')
}

function configPath(root: string, env: NodeJS.ProcessEnv): string {
  return env.ORB_CONFIG ? resolve(root, env.ORB_CONFIG) : join(root, 'orb.config.json')
}

function readConfig(path: string): Record<string, unknown> {
  return existsSync(path) ? readJson(path, 'orb.config.json') : {}
}

function backendConfig(raw: Record<string, unknown>): BackendConfig {
  const active = object(raw.harness, 'harness')
  const current = harness(active)
  const saved = object(raw.backends, 'backends')
  const backendOptions: BackendOption[] = []
  for (const type of BACKEND_TYPES) {
    if (type === 'openai' && type !== current.type && saved[type] === undefined) continue
    if (type === 'hermes') { backendOptions.push({ type, models: [] }); continue }
    const entry = type === current.type ? active : object(saved[type], `backends.${type}`)
    const models = entry.models ?? []
    if (!Array.isArray(models)) fail(`models for ${type} must be a list of model IDs`)
    const model = entry.model === undefined ? undefined : modelName(type, entry.model)
    const choices = [...(model ? [model] : []), ...MODEL_PRESETS[type], ...models.map(value => modelName(type, value))]
    backendOptions.push({ type, model, models: [...new Set(choices)] })
  }
  return { harness: current, backendOptions }
}

/** Prepare and validate a menu choice before replacing the active client or config file. */
export function prepareBackendChange(root: string, selection: BackendSelection, env: NodeJS.ProcessEnv = process.env) {
  const path = configPath(root, env)
  const raw = readConfig(path)
  const current = backendConfig(raw)
  const option = current.backendOptions.find(item => item.type === selection.type)
  if (!option || (selection.model === undefined ? selection.type === 'openai' : !option.models.includes(selection.model))) fail('the selected backend model is unavailable')

  const active = object(raw.harness, 'harness')
  const saved = object(raw.backends, 'backends')
  const switching = selection.type !== current.harness.type
  const next: Record<string, unknown> = !switching
    ? { ...active, type: selection.type }
    : { ...object(saved[selection.type], `backends.${selection.type}`), type: selection.type }
  if (option.model !== selection.model) {
    if (selection.type === 'antigravity') delete next.effort
    // Keep a manually configured model selectable after its first replacement.
    if (option.model && !MODEL_PRESETS[selection.type].includes(option.model)) {
      const extras = Array.isArray(next.models) ? next.models.map(value => modelName(selection.type, value)) : []
      next.models = [...new Set([option.model, ...extras])]
    }
  }
  if (selection.model === undefined) delete next.model
  else next.model = selection.model
  const backends = { ...saved }
  if (switching) {
    backends[current.harness.type] = active
    delete backends[selection.type]
  }
  const updated = { ...raw, harness: next, backends }
  return {
    ...backendConfig(updated),
    save() {
      const temporary = `${path}.${randomUUID()}.tmp`
      try {
        writeFileSync(temporary, `${JSON.stringify(updated, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
        if (JSON.stringify(readConfig(path)) !== JSON.stringify(raw)) fail('settings changed on disk. Restart Orbital and try again.')
        renameSync(temporary, path)
      } finally { rmSync(temporary, { force: true }) }
    }
  }
}

/** Reads orb.config.json from the app root (or ORB_CONFIG). Missing file means the bundled Megan persona on Hermes. */
export function loadConfig(root: string, env: NodeJS.ProcessEnv = process.env): OrbConfig {
  const raw = readConfig(configPath(root, env))
  const personaPath = text(raw.persona, 'persona', 300, 'personas/megan')
  const user = object(raw.user, 'user')
  if (raw.speakerFilter !== undefined && typeof raw.speakerFilter !== 'boolean') fail('speakerFilter must be true or false')
  return {
    user: { name: text(user.name, 'user.name', 60, 'the user') },
    persona: loadPersona(isAbsolute(personaPath) ? personaPath : join(root, personaPath)),
    ...backendConfig(raw),
    // Off by default: any voice is transcribed. true requires an enrolled voice match.
    speakerFilter: raw.speakerFilter === true
  }
}

function fill(text: string, config: OrbConfig): string {
  return text.replace(/\{\{\s*name\s*\}\}/g, config.persona.name).replace(/\{\{\s*user\s*\}\}/g, config.user.name)
}

/** Personality text with {{name}} / {{user}} filled in. */
export function personalityPrompt(config: OrbConfig): string { return fill(config.persona.personality, config) }

/** A built-in persona line with {{name}} / {{user}} filled in. */
export function personaMessage(config: OrbConfig | undefined, key: keyof PersonaMessages): string {
  return config ? fill(config.persona.messages[key], config) : DEFAULT_MESSAGES[key].replace('{{name}}', 'Megan').replace('{{user}}', 'there')
}
