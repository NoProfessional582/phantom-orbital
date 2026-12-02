import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { loadConfig, personalityPrompt, prepareBackendChange } from './orb-config'

function project(files: Record<string, unknown>) {
  const root = mkdtempSync(join(tmpdir(), 'orb-config-test-'))
  for (const [name, value] of Object.entries(files)) {
    mkdirSync(join(root, name, '..'), { recursive: true })
    writeFileSync(join(root, name), typeof value === 'string' ? value : JSON.stringify(value))
  }
  return root
}

test('the bundled Megan persona loads with her accepted voice tuning', () => {
  const config = loadConfig(process.cwd(), {})
  expect(config.persona.name).toBe('Megan')
  expect(config.persona.wakePhrase).toBe('Hey Megan')
  expect(config.persona.voice).toEqual({ model: 'en_US-amy-medium', lengthScale: 0.7, noiseScale: 0.5, noiseW: 0.8, volume: 0.65 })
  expect(config.persona.personality).toContain('{{user}}')
})

test('every harness example in orb.config.example.json is accepted by loadConfig', () => {
  const examples = JSON.parse(readFileSync(join(process.cwd(), 'orb.config.example.json'), 'utf8'))._examples as Record<string, Record<string, unknown>>
  for (const [name, harness] of Object.entries(examples)) {
    const root = project({ 'orb.config.json': { persona: join(process.cwd(), 'personas', 'megan'), harness } })
    try {
      expect(loadConfig(root, {}).harness, name).toMatchObject(harness)
    } finally { rmSync(root, { recursive: true, force: true }) }
  }
})

test('a custom persona, user and OpenAI-compatible harness are read from orb.config.json', () => {
  const root = project({
    'orb.config.json': { persona: 'personas/nova', user: { name: 'Sam' }, harness: { type: 'openai', endpoint: 'http://127.0.0.1:11434/v1', model: 'llama3.1' } },
    'personas/nova/persona.json': { name: 'Nova', wakePhrase: 'Hey Nova', voice: { model: 'en_GB-alba-medium', lengthScale: 1 } },
    'personas/nova/personality.md': 'You are {{name}}, helping {{ user }}.'
  })
  try {
    const config = loadConfig(root, {})
    expect(config.harness).toEqual({ type: 'openai', endpoint: 'http://127.0.0.1:11434/v1', model: 'llama3.1', apiKeyEnv: undefined, apiKeyFile: undefined, sendPersonality: true })
    expect(config.persona.voice).toMatchObject({ model: 'en_GB-alba-medium', lengthScale: 1, volume: 0.65 })
    expect(config.persona.fillers).toEqual([])
    expect(personalityPrompt(config)).toBe('You are Nova, helping Sam.')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('Antigravity settings use safe defaults and preserve model-specific effort behavior', () => {
  const parseHarness = (harness: Record<string, unknown>) => {
    const root = project({ 'orb.config.json': { harness }, 'personas/megan/persona.json': { name: 'Megan', wakePhrase: 'Hey Megan' } })
    try { return loadConfig(root, {}).harness } finally { rmSync(root, { recursive: true, force: true }) }
  }
  expect(parseHarness({ type: 'antigravity' })).toEqual({ type: 'antigravity', command: 'agy', model: 'gemini-4-hydrogen', effort: 'medium', mode: 'auto', workspace: undefined, sendPersonality: true })
  expect(parseHarness({ type: 'antigravity', effort: 'low' })).toMatchObject({ model: 'gemini-4-hydrogen', effort: 'low' })
  expect(parseHarness({ type: 'antigravity', model: 'gemini-3.8-flash-low' })).toMatchObject({ model: 'gemini-3.8-flash-low', effort: undefined })
  expect(parseHarness({ type: 'antigravity', model: 'gemini-3.8-flash', effort: 'high' })).toMatchObject({ model: 'gemini-3.8-flash', effort: 'high' })
})

test('Antigravity settings round-trip when configured', () => {
  const root = project({ 'orb.config.json': { harness: { type: 'antigravity', command: '/opt/agy', model: 'gemini-3.8-flash-low', effort: 'xhigh', mode: 'accept-edits', workspace: 'work/agy', sendPersonality: false } }, 'personas/megan/persona.json': { name: 'Megan', wakePhrase: 'Hey Megan' } })
  try {
    expect(loadConfig(root, {}).harness).toEqual({ type: 'antigravity', command: '/opt/agy', model: 'gemini-3.8-flash-low', effort: 'xhigh', mode: 'accept-edits', workspace: 'work/agy', sendPersonality: false })
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test.each([['claude-code', 'claude'], ['codex', 'codex']])('%s supports defaults and custom CLI settings', (type, command) => {
  const root = project({ 'personas/megan/persona.json': { name: 'Megan', wakePhrase: 'Hey Megan' } })
  const parse = (settings: Record<string, unknown>) => {
    writeFileSync(join(root, 'orb.config.json'), JSON.stringify({ harness: { type, ...settings } }))
    return loadConfig(root, {}).harness
  }
  try {
    expect(parse({})).toEqual({ type, command, model: undefined, workspace: undefined, sendPersonality: true })
    const custom = { command: `C:/Program Files/${command}.exe`, model: 'custom-model', workspace: 'work/notes', sendPersonality: false }
    expect(parse(custom)).toEqual({ type, ...custom })
    expect(() => parse({ command: `${command}.cmd` })).toThrow(/harness.command/)
    expect(() => parse({ model: '--flag' })).toThrow(/harness.model/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test.each([
  [{ mode: 'unsafe' }, /harness\.mode/],
  [{ effort: 'extreme' }, /harness\.effort/],
  [{ model: 'model with spaces' }, /harness\.model/],
  [{ model: 'model/path' }, /harness\.model/],
  [{ command: 'agy\n--unsafe' }, /harness\.command/],
  [{ command: 'agy.cmd' }, /harness\.command/],
  [{ command: 'agy.BAT' }, /harness\.command/]
])('rejects invalid Antigravity settings %#', (settings, message) => {
  const root = project({ 'orb.config.json': { harness: { type: 'antigravity', ...settings } }, 'personas/megan/persona.json': { name: 'Megan', wakePhrase: 'Hey Megan' } })
  try { expect(() => loadConfig(root, {})).toThrow(message) } finally { rmSync(root, { recursive: true, force: true }) }
})

test.each([
  [{ harness: { type: 'openai', endpoint: 'https://x.test/v1', model: 'm', apiKey: 'sk-inline' } }, /not in orb.config.json/],
  [{ harness: { type: 'other' } }, /hermes.*openai.*antigravity/],
  [{ harness: { type: 'hermes', profile: '../default' } }, /harness.profile/]
])('rejects unsafe or unknown settings %#', (config, message) => {
  const root = project({ 'orb.config.json': config, 'personas/megan/persona.json': { name: 'Megan', wakePhrase: 'Hey Megan' } })
  try { expect(() => loadConfig(root, {})).toThrow(message) } finally { rmSync(root, { recursive: true, force: true }) }
})

test.each([{ wakePhrase: 'Megan' }, { wakePhrase: 'Hey Megan 2' }, { voice: { model: '../../evil' } }, { voice: { lengthScale: 5 } }, { fillers: ['x'.repeat(81)] }])('rejects invalid persona %#', persona => {
  const root = project({ 'personas/megan/persona.json': { name: 'Megan', wakePhrase: 'Hey Megan', ...persona } })
  try { expect(() => loadConfig(root, {})).toThrow(/orb.config/) } finally { rmSync(root, { recursive: true, force: true }) }
})

test('the speaker filter is off unless orb.config.json turns it on', () => {
  const persona = join(process.cwd(), 'personas', 'megan')
  const config = (value?: unknown) => loadConfig(project({ 'orb.config.json': { persona, ...(value === undefined ? {} : { speakerFilter: value }) } }), {})
  expect(config().speakerFilter).toBe(false)
  expect(config(true).speakerFilter).toBe(true)
  expect(() => config('yes')).toThrow('speakerFilter must be true or false')
})

test('tray choices persist across launches and retain each backend’s settings', () => {
  const name = 'custom.json'
  const env = { ORB_CONFIG: name }
  const root = project({
    [name]: {
      persona: join(process.cwd(), 'personas', 'megan'), speakerFilter: true, unknownSetting: 'keep this',
      harness: { type: 'antigravity', command: 'C:/tools/agy.exe', workspace: 'documents', model: 'gemini-4-hydrogen', effort: 'medium', models: ['custom-gemini'] },
      backends: { openai: { endpoint: 'http://localhost:11434/v1', model: 'llama3.1', models: ['different-model'] } }
    }
  })
  try {
    const change = prepareBackendChange(root, { type: 'codex', model: 'gpt-6.2-sol' }, env)
    expect(loadConfig(root, env).harness.type).toBe('antigravity')
    expect(change.harness).toMatchObject({ type: 'codex', model: 'gpt-6.2-sol' })
    change.save()
    expect(loadConfig(root, env).harness).toMatchObject({ type: 'codex', model: 'gpt-6.2-sol' })

    const openai = prepareBackendChange(root, { type: 'openai', model: 'different-model' }, env)
    expect(openai.harness).toMatchObject({ endpoint: 'http://localhost:11434/v1', model: 'different-model' })
    openai.save()
    expect(loadConfig(root, env).backendOptions.find(option => option.type === 'openai')?.models).toContain('llama3.1')
    const returnToAntigravity = prepareBackendChange(root, { type: 'antigravity', model: 'gemini-4-hydrogen' }, env)
    expect(returnToAntigravity.harness).toMatchObject({ command: 'C:/tools/agy.exe', workspace: 'documents', effort: 'medium' })
    returnToAntigravity.save()
    prepareBackendChange(root, { type: 'antigravity', model: 'custom-gemini' }, env).save()
    expect(loadConfig(root, env).harness).toMatchObject({ type: 'antigravity', model: 'custom-gemini', effort: undefined })
    expect(JSON.parse(readFileSync(join(root, name), 'utf8'))).toMatchObject({ speakerFilter: true, unknownSetting: 'keep this' })
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('tray defaults clear explicit models and absent endpoints stay out of the menu', () => {
  const root = project({ 'orb.config.json': { persona: join(process.cwd(), 'personas', 'megan'), harness: { type: 'claude-code', model: 'sonnet' } } })
  try {
    expect(loadConfig(root, {}).backendOptions.map(item => item.type)).not.toContain('openai')
    const change = prepareBackendChange(root, { type: 'claude-code' }, {})
    change.save()
    expect(loadConfig(root, {}).harness).toMatchObject({ type: 'claude-code', model: undefined })
    expect(() => prepareBackendChange(root, { type: 'openai', model: 'llama3.1' }, {})).toThrow(/unavailable/)
    expect(() => prepareBackendChange(root, { type: 'claude-code', model: '--flag' }, {})).toThrow(/unavailable/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('a tray change preserves intervening file edits', () => {
  const root = project({ 'orb.config.json': { persona: join(process.cwd(), 'personas', 'megan') } })
  try {
    const change = prepareBackendChange(root, { type: 'codex' }, {})
    const edited = '{"harness":{"type":"hermes"},"speakerFilter":true}'
    writeFileSync(join(root, 'orb.config.json'), edited)
    expect(() => change.save()).toThrow(/changed on disk/)
    expect(readFileSync(join(root, 'orb.config.json'), 'utf8')).toBe(edited)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('persona messages fill in names and fall back to plain defaults', async () => {
  const { personaMessage, DEFAULT_MESSAGES } = await import('./orb-config')
  const megan = loadConfig(process.cwd(), {})
  expect(personaMessage(megan, 'backgroundDone')).toBe("Megan finished your background task. You're welcome.")
  expect(personaMessage(megan, 'voicePreview')).not.toContain('{{')
  const plain = loadConfig(project({ 'personas/p/persona.json': { name: 'Nova', wakePhrase: 'Hey Nova' }, 'orb.config.json': { persona: 'personas/p', user: { name: 'Sam' } } }), {})
  expect(plain.persona.messages).toEqual(DEFAULT_MESSAGES)
  expect(personaMessage(plain, 'voicePreview')).toBe('Hello Sam. I am Nova, speaking locally on this computer.')
  expect(() => loadConfig(project({ 'personas/p/persona.json': { name: 'Nova', wakePhrase: 'Hey Nova', messages: { stillWorking: 'two\nlines' } }, 'orb.config.json': { persona: 'personas/p' } }), {})).toThrow('messages.stillWorking')
})
