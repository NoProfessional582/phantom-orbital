import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { ChatSnapshot } from '../shared/chat'

const spawnCalls = vi.hoisted(
  () => [] as Array<{ command: string; args: readonly string[]; options: SpawnOptions; child: ChildProcess }>
)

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
let savedLogEnv: string | undefined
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

function permissionReplies(log: Record<string, unknown>[]): Record<string, unknown>[] {
  return log.filter((m) => m.method === undefined && typeof m.id === 'string')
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
  tempDir = mkdtempSync(join(tmpdir(), 'orb-agy-approval-test-'))
  logFile = join(tempDir, 'fake-agy.log.jsonl')
  savedLogEnv = process.env.FAKE_AGY_LOG
  process.env.FAKE_AGY_LOG = logFile
})

afterEach(async () => {
  vi.restoreAllMocks()
  while (clientsToDispose.length > 0) {
    clientsToDispose.pop()!.dispose()
  }
  for (const call of spawnCalls) {
    if (call.child.pid) {
      await waitForExit(call.child).catch(() => {})
    }
  }
  if (savedLogEnv === undefined) delete process.env.FAKE_AGY_LOG
  else process.env.FAKE_AGY_LOG = savedLogEnv
  rmSync(tempDir, { recursive: true, force: true })
})

describe('AntigravityClient approval cards with ChatController', () => {
  test('saved consent covers the registered account tool but cannot approve a matching title or a revoked grant', async () => {
    const controller = new AbortController()
    const client = createClient({ accounts: { url: 'http://127.0.0.1:9876/mcp', token: 'synthetic', tools: ['search_mail'] }, accountPermissionSignal: controller.signal })
    const snapshots: ChatSnapshot[] = []
    const chat = new ChatController(client, snapshot => snapshots.push(snapshot))
    await chat.submit('permission-account')
    expect(chat.snapshot.answer).toContain('Permission outcome: allow.')
    expect(snapshots.some(snapshot => snapshot.approval)).toBe(false)

    const spoof = chat.submit('permission-spoof')
    await waitUntil(() => !!chat.snapshot.approval)
    await chat.respondApproval({ id: chat.snapshot.approval!.id, choice: 'deny' })
    await spoof
    expect(chat.snapshot.answer).toContain('Permission outcome: deny.')

    controller.abort()
    await chat.submit('permission-account')
    expect(chat.snapshot.notice).toBe('Stopped.')
    expect(permissionReplies(readLog()).at(-1)).toMatchObject({ result: { outcome: { outcome: 'cancelled' } } })
  })

  test('permission request shows an approval card and fake receives nothing until the user responds', async () => {
    const client = createClient()
    const chat = new ChatController(client, () => {})

    const submitPromise = chat.submit('request permission')
    await waitUntil(() => chat.snapshot.state === 'approval')

    const card = chat.snapshot.approval
    expect(card).toBeDefined()
    expect(card!.pending).toBe(false)
    expect(card!.action.trim().length).toBeGreaterThan(0)
    expect(card!.action).toContain('Run command')
    expect(card!.action).toContain('rm -rf /tmp/synthetic-example')

    // Give the event loop a moment to prove nothing is sent before the user responds.
    await new Promise((r) => setTimeout(r, 60))
    expect(permissionReplies(readLog())).toHaveLength(0)
    expect(chat.snapshot.state).toBe('approval')

    await chat.stop()
    await submitPromise
  })

  test('Approve once sends allow_once optionId exactly once, clears the card, and completes the reply', async () => {
    const client = createClient()
    const snapshots: ChatSnapshot[] = []
    const chat = new ChatController(client, (s) => snapshots.push(s))

    const submitPromise = chat.submit('request permission')
    await waitUntil(() => chat.snapshot.state === 'approval')

    const card = chat.snapshot.approval!
    await chat.respondApproval({ id: card.id, choice: 'once' })
    // Second click on the same card must not send a second reply.
    await chat.respondApproval({ id: card.id, choice: 'once' })
    await submitPromise

    expect(chat.snapshot.state).toBe('idle')
    expect(chat.snapshot.busy).toBe(false)
    expect(chat.snapshot.approval).toBeUndefined()
    expect(chat.snapshot.answer).toBe('Permission outcome: allow.')
    expect(snapshots.some((s) => s.notice === 'Approval settled by backend.')).toBe(true)

    const replies = permissionReplies(readLog())
    expect(replies).toHaveLength(1)
    expect(replies[0]).toEqual({
      jsonrpc: '2.0',
      id: '1',
      result: { outcome: { outcome: 'selected', optionId: 'allow' } }
    })
  })

  test('Deny sends reject_once optionId, clears the card, and completes the reply without any allow', async () => {
    const client = createClient()
    const chat = new ChatController(client, () => {})

    const submitPromise = chat.submit('request permission')
    await waitUntil(() => chat.snapshot.state === 'approval')

    const card = chat.snapshot.approval!
    await chat.respondApproval({ id: card.id, choice: 'deny' })
    await submitPromise

    expect(chat.snapshot.state).toBe('idle')
    expect(chat.snapshot.busy).toBe(false)
    expect(chat.snapshot.approval).toBeUndefined()
    expect(chat.snapshot.answer).toBe('Permission outcome: deny.')

    const log = readLog()
    const replies = permissionReplies(log)
    expect(replies).toHaveLength(1)
    expect(replies[0]).toEqual({
      jsonrpc: '2.0',
      id: '1',
      result: { outcome: { outcome: 'selected', optionId: 'deny' } }
    })
    expect(JSON.stringify(log)).not.toContain('"optionId":"allow"')
  })

  test('card expiry (shortened ChatController timer) answers cancelled before session/cancel and ends Stopped.', async () => {
    const realSetTimeout = globalThis.setTimeout
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => realSetTimeout(fn, ms === 120_000 ? 60 : ms, ...args)) as typeof setTimeout)

    const client = createClient()
    const chat = new ChatController(client, () => {})

    const submitPromise = chat.submit('request permission')
    await waitUntil(() => chat.snapshot.state === 'approval')

    await submitPromise

    expect(chat.snapshot.state).toBe('idle')
    expect(chat.snapshot.busy).toBe(false)
    expect(chat.snapshot.approval).toBeUndefined()
    expect(chat.snapshot.notice).toBe('Stopped.')

    const log = readLog()
    const replies = permissionReplies(log)
    expect(replies).toHaveLength(1)
    expect(replies[0]).toEqual({
      jsonrpc: '2.0',
      id: '1',
      result: { outcome: { outcome: 'cancelled' } }
    })
    const replyIndex = log.indexOf(replies[0])
    const cancelIndex = log.findIndex((m) => m.method === 'session/cancel')
    expect(cancelIndex).toBeGreaterThan(replyIndex)
    expect(JSON.stringify(log)).not.toContain('"optionId":"allow"')
  })

  test('Stop while an approval card is pending answers cancelled before session/cancel and ends Stopped.', async () => {
    const client = createClient()
    const chat = new ChatController(client, () => {})

    const submitPromise = chat.submit('request permission')
    await waitUntil(() => chat.snapshot.state === 'approval')

    await chat.stop()
    await submitPromise

    expect(chat.snapshot.state).toBe('idle')
    expect(chat.snapshot.busy).toBe(false)
    expect(chat.snapshot.approval).toBeUndefined()
    expect(chat.snapshot.notice).toBe('Stopped.')

    const log = readLog()
    const replies = permissionReplies(log)
    expect(replies).toHaveLength(1)
    expect(replies[0]).toEqual({
      jsonrpc: '2.0',
      id: '1',
      result: { outcome: { outcome: 'cancelled' } }
    })
    const replyIndex = log.indexOf(replies[0])
    const cancelIndex = log.findIndex((m) => m.method === 'session/cancel')
    expect(cancelIndex).toBeGreaterThan(replyIndex)
    expect(JSON.stringify(log)).not.toContain('"optionId":"allow"')

    // Process stays alive for the next run after a clean cancel.
    await chat.submit('after cancel')
    expect(chat.snapshot.answer).toBe('Echo: after cancel')
    expect(spawnCalls).toHaveLength(1)
  })

  test('requests offering only *_always options never produce a card or send an allow', async () => {
    const client = createClient()
    const snapshots: ChatSnapshot[] = []
    const chat = new ChatController(client, (s) => snapshots.push(s))

    await chat.submit('permission-always')

    expect(chat.snapshot.busy).toBe(false)
    expect(snapshots.some((s) => s.state === 'approval' || s.approval !== undefined)).toBe(false)

    const log = readLog()
    const replies = permissionReplies(log)
    expect(replies).toHaveLength(1)
    expect(replies[0]).toEqual({
      jsonrpc: '2.0',
      id: '1',
      result: { outcome: { outcome: 'cancelled' } }
    })
    expect(JSON.stringify(log)).not.toContain('allow-always')
    expect(JSON.stringify(log)).not.toContain('deny-always')
  })

  test('requests missing allow_once but offering reject_once reply reject_once with no card', async () => {
    const client = createClient()
    const snapshots: ChatSnapshot[] = []
    const chat = new ChatController(client, (s) => snapshots.push(s))

    await chat.submit('permission-no-allow-once')

    expect(chat.snapshot.state).toBe('idle')
    expect(chat.snapshot.answer).toBe('Permission outcome: deny.')
    expect(snapshots.some((s) => s.state === 'approval' || s.approval !== undefined)).toBe(false)

    const log = readLog()
    const replies = permissionReplies(log)
    expect(replies).toHaveLength(1)
    expect(replies[0]).toEqual({
      jsonrpc: '2.0',
      id: '1',
      result: { outcome: { outcome: 'selected', optionId: 'deny' } }
    })
    expect(JSON.stringify(log)).not.toContain('allow-always')
  })

  test('permission requests for another session are answered cancelled with no card', async () => {
    const client = createClient()
    const snapshots: ChatSnapshot[] = []
    const chat = new ChatController(client, (s) => snapshots.push(s))

    await chat.submit('permission-foreign')

    expect(chat.snapshot.state).toBe('idle')
    expect(chat.snapshot.answer).toBe('Foreign permission outcome: cancelled.')
    expect(snapshots.some((s) => s.state === 'approval' || s.approval !== undefined)).toBe(false)

    const replies = permissionReplies(readLog())
    expect(replies).toHaveLength(1)
    expect(replies[0]).toEqual({
      jsonrpc: '2.0',
      id: '1',
      result: { outcome: { outcome: 'cancelled' } }
    })
  })

  test('overlong CommandLine is capped to <=2000 chars and allow_once is chosen over allow_always', async () => {
    const client = createClient()
    const chat = new ChatController(client, () => {})

    const submitPromise = chat.submit('permission-long')
    await waitUntil(() => chat.snapshot.state === 'approval')

    const card = chat.snapshot.approval!
    expect(card.action.length).toBeGreaterThan(0)
    expect(card.action.length).toBeLessThanOrEqual(2000)

    await chat.respondApproval({ id: card.id, choice: 'once' })
    await submitPromise

    expect(chat.snapshot.state).toBe('idle')
    expect(chat.snapshot.answer).toBe('Permission outcome: allow.')
    const replies = permissionReplies(readLog())
    expect(replies).toHaveLength(1)
    expect(replies[0]).toEqual({
      jsonrpc: '2.0',
      id: '1',
      result: { outcome: { outcome: 'selected', optionId: 'allow' } }
    })
  })

  test('second approval() for the same request throws and ChatController shows Approval delivery is uncertain', async () => {
    const client = createClient()
    let capturedRunId = ''
    let capturedRequestId = ''
    const origEvents = client.events.bind(client)
    vi.spyOn(client, 'events').mockImplementation(async function* (id: string, signal?: AbortSignal) {
      for await (const ev of origEvents(id, signal)) {
        if (ev.data.event === 'approval.request') {
          capturedRunId = String(ev.data.run_id)
          capturedRequestId = String(ev.data.request_id)
        }
        yield ev
      }
    })

    const snapshots: ChatSnapshot[] = []
    const chat = new ChatController(client, (s) => snapshots.push(s))

    const submitPromise = chat.submit('request permission')
    await waitUntil(() => chat.snapshot.state === 'approval')

    const card = chat.snapshot.approval!
    expect(capturedRunId).not.toBe('')
    expect(capturedRequestId).not.toBe('')

    // First approval succeeds directly; an immediate second approval via ChatController throws.
    const firstApproval = client.approval(capturedRunId, capturedRequestId, 'deny')
    await chat.respondApproval({ id: card.id, choice: 'once' })
    await firstApproval

    // Direct second call also rejects.
    await expect(client.approval(capturedRunId, capturedRequestId, 'once')).rejects.toThrow()
    await expect(client.approval(capturedRunId, 'unknown-req', 'deny')).rejects.toThrow()

    await submitPromise

    expect(snapshots.some((s) => s.notice.includes('Approval delivery is uncertain'))).toBe(true)
    const log = readLog()
    const replies = permissionReplies(log)
    expect(replies).toHaveLength(1)
    expect(replies[0]).toEqual({
      jsonrpc: '2.0',
      id: '1',
      result: { outcome: { outcome: 'selected', optionId: 'deny' } }
    })
    expect(JSON.stringify(log)).not.toContain('"optionId":"allow"')
  })

  test('approval() after the child process died throws and ChatController shows Approval delivery is uncertain', async () => {
    const client = createClient()
    let capturedRunId = ''
    let capturedRequestId = ''
    const origEvents = client.events.bind(client)
    vi.spyOn(client, 'events').mockImplementation(async function* (id: string, signal?: AbortSignal) {
      for await (const ev of origEvents(id, signal)) {
        if (ev.data.event === 'approval.request') {
          capturedRunId = String(ev.data.run_id)
          capturedRequestId = String(ev.data.request_id)
        }
        yield ev
      }
    })

    const snapshots: ChatSnapshot[] = []
    const chat = new ChatController(client, (s) => snapshots.push(s))

    const submitPromise = chat.submit('request permission')
    await waitUntil(() => chat.snapshot.state === 'approval')

    const card = chat.snapshot.approval!
    const child = spawnCalls[0].child
    child.kill('SIGKILL')

    await chat.respondApproval({ id: card.id, choice: 'once' })
    await waitForExit(child)
    await submitPromise

    expect(snapshots.some((s) => s.notice.includes('Approval delivery is uncertain'))).toBe(true)
    await expect(client.approval(capturedRunId, capturedRequestId, 'once')).rejects.toThrow()
    expect(permissionReplies(readLog())).toHaveLength(0)
  })

  test('dispose() during a pending permission cleanly cancels and kills the child', async () => {
    const client = createClient()
    const chat = new ChatController(client, () => {})

    const submitPromise = chat.submit('request permission')
    await waitUntil(() => chat.snapshot.state === 'approval')

    const child = spawnCalls[0].child
    client.dispose()

    await waitForExit(child)
    await submitPromise

    expect(chat.snapshot.state).toBe('idle')
    expect(chat.snapshot.busy).toBe(false)
    expect(chat.snapshot.approval).toBeUndefined()
    expect(chat.snapshot.notice).toBe('Stopped.')
  })
})
