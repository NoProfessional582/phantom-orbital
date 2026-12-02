import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { ChatSnapshot } from '../shared/chat'

const spawnCalls = vi.hoisted(() => [] as Array<{ command: string; args: readonly string[]; options: SpawnOptions; child: ChildProcess }>)

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    spawn: ((command: string, args?: readonly string[], options?: SpawnOptions) => {
      const child = actual.spawn(command, args ?? [], options ?? {})
      spawnCalls.push({ command, args: args ?? [], options: options ?? {}, child })
      return child
    }) as typeof actual.spawn
  }
})

import { AntigravityClient } from './antigravity-client'
import { ChatController } from './chat-controller'

const FAKE_AGY = resolve('scripts/fake-agy.mjs')

let tempDir: string
let logFile: string
let savedEnv: Record<string, string | undefined>
const clientsToDispose: AntigravityClient[] = []

function createClient(overrides: Partial<ConstructorParameters<typeof AntigravityClient>[0]> = {}): AntigravityClient {
  const client = new AntigravityClient({
    command: process.execPath,
    args: [FAKE_AGY],
    workspace: tempDir,
    ...overrides
  })
  clientsToDispose.push(client)
  return client
}

function readLog(): Record<string, unknown>[] {
  try {
    const content = readFileSync(logFile, 'utf8').trim()
    if (!content) return []
    return content.split('\n').map((line) => JSON.parse(line) as Record<string, unknown>)
  } catch {
    return []
  }
}

function waitForExit(child: ChildProcess, timeoutMs = 3000): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise((resolveExit, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for child process to exit')), timeoutMs)
    child.once('exit', () => {
      clearTimeout(timer)
      resolveExit()
    })
  })
}

async function waitUntil(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition')
    await new Promise((r) => setTimeout(r, 15))
  }
}

beforeEach(() => {
  spawnCalls.length = 0
  tempDir = mkdtempSync(join(tmpdir(), 'orb-agy-test-'))
  logFile = join(tempDir, 'fake-agy.log.jsonl')
  savedEnv = {
    FAKE_AGY_LOG: process.env.FAKE_AGY_LOG,
    FAKE_AGY_NO_AUTO: process.env.FAKE_AGY_NO_AUTO,
    FAKE_AGY_AUTH: process.env.FAKE_AGY_AUTH,
    FAKE_AGY_FIXED_EFFORT: process.env.FAKE_AGY_FIXED_EFFORT
  }
  process.env.FAKE_AGY_LOG = logFile
  delete process.env.FAKE_AGY_NO_AUTO
  delete process.env.FAKE_AGY_AUTH
  delete process.env.FAKE_AGY_FIXED_EFFORT
})

afterEach(async () => {
  while (clientsToDispose.length > 0) {
    clientsToDispose.pop()!.dispose()
  }
  for (const call of spawnCalls) {
    if (call.child.pid) {
      await waitForExit(call.child).catch(() => {})
    }
  }
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(tempDir, { recursive: true, force: true })
})

describe('AntigravityClient with ChatController', () => {
  test('streams answer, reuses sessionId on follow-up, and opens a new session after resetSession()', async () => {
    const client = createClient()
    const answers: string[] = []
    const chat = new ChatController(client, (s) => answers.push(s.answer))

    await chat.submit('hello world')
    expect(chat.snapshot.state).toBe('idle')
    expect(chat.snapshot.busy).toBe(false)
    expect(chat.snapshot.answer).toBe('Echo: hello world')
    expect(answers.some((a) => a.length > 0 && a.length < 'Echo: hello world'.length)).toBe(true)

    await chat.submit('second turn')
    expect(chat.snapshot.state).toBe('idle')
    expect(chat.snapshot.answer).toBe('Echo: second turn')

    await chat.newConversation()
    await chat.submit('fresh turn')
    expect(chat.snapshot.state).toBe('idle')
    expect(chat.snapshot.answer).toBe('Echo: fresh turn')

    const log = readLog()
    const inits = log.filter((m) => m.method === 'initialize')
    const newSessions = log.filter((m) => m.method === 'session/new')
    const prompts = log.filter((m) => m.method === 'session/prompt')

    expect(spawnCalls).toHaveLength(1)
    expect(inits).toHaveLength(1)
    expect(newSessions).toHaveLength(2)
    expect(prompts).toHaveLength(3)

    const s1 = (prompts[0].params as Record<string, unknown>).sessionId
    const s2 = (prompts[1].params as Record<string, unknown>).sessionId
    const s3 = (prompts[2].params as Record<string, unknown>).sessionId
    expect(s1).toBe(s2)
    expect(s3).not.toBe(s1)
  })

  test('tools scenario transitions working -> thinking and outputs only text after the tool call', async () => {
    const client = createClient()
    const states: ChatSnapshot['state'][] = []
    const chat = new ChatController(client, (s) => states.push(s.state))

    await chat.submit('use tools please')

    expect(chat.snapshot.state).toBe('idle')
    expect(chat.snapshot.answer).toBe('Final answer after tool.')
    expect(chat.snapshot.speech?.text).toBe('Final answer after tool.')
    expect(chat.snapshot.answer).not.toContain('Let me check')

    const workingIdx = states.indexOf('working')
    const thinkingAfterWorkingIdx = states.indexOf('thinking', workingIdx + 1)
    expect(workingIdx).toBeGreaterThan(-1)
    expect(thinkingAfterWorkingIdx).toBeGreaterThan(workingIdx)
  })

  test('thought scenario never exposes thought chunks in answer or speech', async () => {
    const client = createClient()
    const snapshots: ChatSnapshot[] = []
    const chat = new ChatController(client, (s) => snapshots.push(s))

    await chat.submit('show thought')

    expect(chat.snapshot.state).toBe('idle')
    expect(chat.snapshot.answer).toBe('Visible answer.')
    expect(chat.snapshot.speech?.text).toBe('Visible answer.')
    for (const snap of snapshots) {
      expect(snap.answer).not.toContain('Hidden internal thought')
      expect(snap.speech?.text ?? '').not.toContain('Hidden internal thought')
    }
  })

  test('sends personality once per session and applies model, effort, and mode in order', async () => {
    const client = createClient({
      system: 'You are Nova, concise and clear.',
      model: 'gemini-4-hydrogen',
      effort: 'medium',
      mode: 'auto'
    })
    const chat = new ChatController(client, () => {})

    await chat.submit('first')
    await chat.submit('second')

    const log = readLog()
    const methods = log.map((m) => m.method)
    expect(methods).toEqual([
      'initialize',
      'session/new',
      'session/set_model',
      'session/set_config_option',
      'session/set_mode',
      'session/prompt',
      'session/prompt'
    ])

    expect(log[0].params).toEqual({
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }
    })
    expect(log[1].params).toEqual({
      cwd: tempDir,
      mcpServers: [],
      _meta: { antigravity: { systemPrompt: { append: 'You are Nova, concise and clear.' } } }
    })
    expect(log[2].params).toMatchObject({ modelId: 'gemini-4-hydrogen' })
    expect(log[3].params).toMatchObject({ configId: 'thought_level', value: 'medium' })
    expect(log[4].params).toMatchObject({ modeId: 'auto' })
  })

  test('omits personality when empty and omits unset model/effort and default mode', async () => {
    const client = createClient({
      system: '',
      mode: 'default'
    })
    const chat = new ChatController(client, () => {})

    await chat.submit('minimal')

    const log = readLog()
    expect(log.map((m) => m.method)).toEqual(['initialize', 'session/new', 'session/prompt'])
    expect(log[1].params).toEqual({ cwd: tempDir, mcpServers: [] })
  })

  test('uses a separate ACP session with authenticated account MCP for one spoken request', async () => {
    const ordinary = createClient()
    const connected = createClient({ accounts: { url: 'http://127.0.0.1:9876/mcp', token: 'synthetic', tools: ['list_calendars'] } })
    const chat = new ChatController(ordinary, () => {})
    const finish = vi.fn()
    chat.openConnectedTurn = vi.fn().mockResolvedValueOnce({ client: connected, finish, cancel: vi.fn() })

    await chat.submit('read my calendar', 'voice')
    expect(chat.snapshot).toMatchObject({ inputOrigin: 'voice', answer: 'Echo: read my calendar' })
    expect(finish).toHaveBeenCalledWith('completed')
    await chat.submit('ordinary request')
    // The main session missed the account-access turn, so it gets that exchange once.
    expect(chat.snapshot.answer).toContain('User: read my calendar\nAssistant: Echo: read my calendar')
    expect(chat.snapshot.answer.endsWith('\nordinary request')).toBe(true)
    const sessions = readLog().filter(entry => entry.method === 'session/new')
    expect(sessions.map(entry => entry.params)).toEqual([
      { cwd: tempDir, mcpServers: [{ type: 'http', name: 'orbital_accounts', url: 'http://127.0.0.1:9876/mcp', headers: [{ name: 'Authorization', value: 'Bearer synthetic' }] }] },
      { cwd: tempDir, mcpServers: [] },
    ])
  })

  test('skips session/set_mode when FAKE_AGY_NO_AUTO=1 and mode is auto', async () => {
    process.env.FAKE_AGY_NO_AUTO = '1'
    const client = createClient({
      model: 'gemini-4-hydrogen',
      effort: 'medium',
      mode: 'auto'
    })
    const chat = new ChatController(client, () => {})

    await chat.submit('auto fallback')

    expect(chat.snapshot.state).toBe('idle')
    expect(chat.snapshot.answer).toBe('Echo: auto fallback')
    const methods = readLog().map((m) => m.method)
    expect(methods).toEqual([
      'initialize',
      'session/new',
      'session/set_model',
      'session/set_config_option',
      'session/prompt'
    ])
  })

  test('Stop during slow ends Stopped. after fake confirms cancellation', async () => {
    const client = createClient()
    const chat = new ChatController(client, () => {})

    const submitPromise = chat.submit('slow task')
    await waitUntil(() => chat.snapshot.answer.includes('tick'))

    await chat.stop()
    await submitPromise

    expect(chat.snapshot.state).toBe('idle')
    expect(chat.snapshot.busy).toBe(false)
    expect(chat.snapshot.notice).toBe('Stopped.')
    expect(readLog().some((m) => m.method === 'session/cancel')).toBe(true)

    // Process stays alive for the next run
    await chat.submit('after stop')
    expect(chat.snapshot.answer).toBe('Echo: after stop')
    expect(spawnCalls).toHaveLength(1)
  })

  test('Stop during stubborn keeps status running until cancelGraceMs, then kills child and respawns on next submit', async () => {
    const client = createClient({ cancelGraceMs: 150 })
    const chat = new ChatController(client, () => {})

    const submitPromise = chat.submit('stubborn task')
    await waitUntil(() => chat.snapshot.answer.includes('Stubborn'))

    const firstChild = spawnCalls[0].child
    const stopPromise = chat.stop()
    // Right after Stop sends session/cancel (before cancelGraceMs), the run is still active (not prematurely cancelled).
    await new Promise((r) => setTimeout(r, 30))
    expect(chat.snapshot.busy).toBe(true)

    await Promise.all([stopPromise, submitPromise])

    await waitForExit(firstChild)
    expect(firstChild.exitCode !== null || firstChild.signalCode !== null).toBe(true)
    expect(chat.snapshot.state).toBe('idle')
    expect(chat.snapshot.busy).toBe(false)
    expect(chat.snapshot.notice).toBe('Stopped.')

    await chat.submit('recovered')
    expect(chat.snapshot.state).toBe('idle')
    expect(chat.snapshot.answer).toBe('Echo: recovered')
    expect(spawnCalls).toHaveLength(2)
  })

  test('crash ends not-busy with notice and next submit respawns without Stop', async () => {
    const client = createClient()
    const chat = new ChatController(client, () => {})

    await chat.submit('crash now')

    expect(chat.snapshot.busy).toBe(false)
    expect(chat.snapshot.state).toBe('offline')
    expect(chat.snapshot.notice).toBe('Antigravity stopped unexpectedly.')

    await chat.submit('back online')
    expect(chat.snapshot.state).toBe('idle')
    expect(chat.snapshot.answer).toBe('Echo: back online')
    expect(spawnCalls).toHaveLength(2)
  })

  test('error and refuse end not-busy with specific notices and allow typing again', async () => {
    const client = createClient()
    const chat = new ChatController(client, () => {})

    await chat.submit('trigger error')
    expect(chat.snapshot.busy).toBe(false)
    expect(chat.snapshot.notice).toBe('Antigravity reported an error: Synthetic prompt error')

    await chat.submit('trigger refuse')
    expect(chat.snapshot.busy).toBe(false)
    expect(chat.snapshot.notice).toBe('Antigravity declined this request.')

    await chat.submit('normal again')
    expect(chat.snapshot.state).toBe('idle')
    expect(chat.snapshot.answer).toBe('Echo: normal again')
  })

  test('invalid model, fixed-effort mismatch, auth failure, and missing command surface exact notices without leaving orb busy', async () => {
    // Invalid model (-32602)
    const badModel = createClient({ model: 'invalid-model' })
    const chatModel = new ChatController(badModel, () => {})
    await chatModel.submit('hi')
    expect(chatModel.snapshot.busy).toBe(false)
    expect(chatModel.snapshot.notice).toBe('Antigravity reported an error: Invalid model: invalid-model')
    // Typing again works without Stop
    await chatModel.submit('retry')
    expect(chatModel.snapshot.user).toBe('retry')
    expect(chatModel.snapshot.busy).toBe(false)

    // Invalid effort (-32602 via FAKE_AGY_FIXED_EFFORT=1)
    process.env.FAKE_AGY_FIXED_EFFORT = '1'
    const badEffort = createClient({ model: 'gemini-pro-orchestrator', effort: 'medium' })
    const chatEffort = new ChatController(badEffort, () => {})
    await chatEffort.submit('hi')
    expect(chatEffort.snapshot.busy).toBe(false)
    expect(chatEffort.snapshot.notice).toBe('Antigravity reported an error: Model does not support thought_level')
    delete process.env.FAKE_AGY_FIXED_EFFORT

    // Auth required (-32000)
    process.env.FAKE_AGY_AUTH = 'required'
    const noAuth = createClient()
    const chatAuth = new ChatController(noAuth, () => {})
    await chatAuth.submit('hi')
    expect(chatAuth.snapshot.busy).toBe(false)
    expect(chatAuth.snapshot.notice).toBe('Antigravity is not signed in. Run agy once in a terminal to sign in.')
    delete process.env.FAKE_AGY_AUTH

    // Missing binary (ENOENT)
    const missing = createClient({ command: join(tempDir, 'no-such-agy-binary'), args: undefined })
    const chatMissing = new ChatController(missing, () => {})
    await chatMissing.submit('hi')
    expect(chatMissing.snapshot.busy).toBe(false)
    expect(chatMissing.snapshot.notice).toBe(
      'Antigravity CLI (agy) not found. Install it or set harness.command to the full path of agy.exe.'
    )
    await chatMissing.submit('still clickable')
    expect(chatMissing.snapshot.user).toBe('still clickable')
    expect(chatMissing.snapshot.busy).toBe(false)
  })

  test('permission scenario pauses for an approval card and delivers user decision', async () => {
    const client = createClient()
    const chat = new ChatController(client, () => {})

    const submitPromise = chat.submit('request permission')
    await waitUntil(() => chat.snapshot.state === 'approval')

    const card = chat.snapshot.approval!
    expect(card).toBeDefined()
    expect(card.action).toContain('rm -rf /tmp/synthetic-example')
    expect(readLog().filter((m) => m.method === undefined && typeof m.id === 'string')).toHaveLength(0)

    await chat.respondApproval({ id: card.id, choice: 'deny' })
    await submitPromise

    expect(chat.snapshot.state).toBe('idle')
    expect(chat.snapshot.approval).toBeUndefined()
    expect(chat.snapshot.answer).toBe('Permission outcome: deny.')

    const log = readLog()
    const permReplies = log.filter((m) => m.method === undefined && typeof m.id === 'string')
    expect(permReplies).toHaveLength(1)
    expect(permReplies[0]).toEqual({
      jsonrpc: '2.0',
      id: '1',
      result: { outcome: { outcome: 'selected', optionId: 'deny' } }
    })
    expect(JSON.stringify(log)).not.toContain('"optionId":"allow"')
  })

  test('never passes unsafe flags and never spawns with a shell', async () => {
    const client = createClient({
      command: join(tempDir, 'missing-agy'),
      args: undefined,
      model: 'gemini-4-hydrogen',
      effort: 'high',
      mode: 'auto'
    })
    const chat = new ChatController(client, () => {})
    await chat.submit('check flags')

    expect(spawnCalls).toHaveLength(1)
    const call = spawnCalls[0]
    expect(call.args).toEqual(['acp'])
    expect(call.args).not.toContain('--dangerously-skip-permissions')
    expect(call.args).not.toContain('--sandbox')
    expect(call.args).not.toContain('--effort')
    expect(call.options.shell).toBe(false)
    expect(call.options.windowsHide).toBe(true)
    expect(call.options.stdio).toBe('pipe')
    expect(call.options.cwd).toBe(tempDir)
  })

  test('prepareSession() called twice spawns one process and one session; dispose() kills the child', async () => {
    const client = createClient()
    const [s1, s2] = await Promise.all([client.prepareSession(), client.prepareSession()])
    const s3 = await client.prepareSession()

    expect(s1).toBe(s2)
    expect(s2).toBe(s3)
    expect(spawnCalls).toHaveLength(1)

    const log = readLog()
    expect(log.filter((m) => m.method === 'initialize')).toHaveLength(1)
    expect(log.filter((m) => m.method === 'session/new')).toHaveLength(1)

    const child = spawnCalls[0].child
    expect(child.pid).toBeTypeOf('number')
    client.dispose()
    await waitForExit(child)
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true)
    expect(() => process.kill(child.pid!, 0)).toThrow()
  })
})
