import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { AcpConnection, AcpError, ConnectionClosedError } from './acp-connection'
import type { SseEvent } from './sse'

export type AntigravityEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'
export type AntigravityMode = 'default' | 'accept-edits' | 'auto' | 'plan'

export interface AntigravityClientOptions {
  command: string
  args?: string[]
  workspace: string
  model?: string
  effort?: AntigravityEffort
  mode?: AntigravityMode
  system?: string
  cancelGraceMs?: number
}

interface ManagedProcess {
  child: ChildProcessWithoutNullStreams
  conn: AcpConnection
}

interface Run {
  id: string
  text: string
  status: 'running' | 'completed' | 'cancelled' | 'failed'
  output: string
  sessionId?: string
  stopRequested: boolean
  cancelTimer?: ReturnType<typeof setTimeout>
  queue: SseEvent[]
  waiter?: () => void
  done: boolean
  startedTools: Set<string>
  completedTools: Set<string>
  segmentText: string
}

const MAX_RUNS = 10
const DEFAULT_CANCEL_GRACE_MS = 10_000
const METHOD_NOT_FOUND = -32601

function safeKill(child: ChildProcess): void {
  try {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill()
    }
  } catch {
    // Process already exited.
  }
}

function cleanErrorMessage(message: string): string {
  const cleaned = message.replace(/\s+/g, ' ').trim().slice(0, 200)
  return cleaned || 'Unknown error'
}

function isEnoent(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const err = error as { code?: unknown; cause?: unknown }
  if (err.code === 'ENOENT') return true
  return err.cause ? isEnoent(err.cause) : false
}

function formatFailureNotice(error: unknown): string {
  if (isEnoent(error)) {
    return 'Antigravity CLI (agy) not found. Install it or set harness.command to the full path of agy.exe.'
  }
  if (error instanceof AcpError) {
    if (error.code === -32000 || /auth/i.test(error.message)) {
      return 'Antigravity is not signed in. Run agy once in a terminal to sign in.'
    }
    return `Antigravity reported an error: ${cleanErrorMessage(error.message)}`
  }
  if (error instanceof ConnectionClosedError) {
    return 'Antigravity stopped unexpectedly.'
  }
  const message = error instanceof Error ? error.message : String(error)
  return `Antigravity reported an error: ${cleanErrorMessage(message)}`
}

export class AntigravityClient {
  private readonly command: string
  private readonly args: string[]
  private readonly workspace: string
  private readonly model?: string
  private readonly effort?: AntigravityEffort
  private readonly mode?: AntigravityMode
  private readonly system?: string
  private readonly cancelGraceMs: number

  private proc?: ManagedProcess
  private pendingProc?: Promise<ManagedProcess>
  private spawningChild?: ChildProcess
  private processGeneration = 0

  private sessionId?: string
  private pendingSession?: Promise<string>
  private sessionGeneration = 0

  private readonly runs = new Map<string, Run>()
  private activeRun?: Run

  constructor(options: AntigravityClientOptions) {
    this.command = options.command
    this.args = options.args ? [...options.args] : ['acp']
    this.workspace = options.workspace
    this.model = options.model
    this.effort = options.effort
    this.mode = options.mode
    this.system = options.system
    this.cancelGraceMs = options.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS
  }

  resetSession(): void {
    this.sessionId = undefined
    this.pendingSession = undefined
    this.sessionGeneration++
  }

  prepareSession(): Promise<string> {
    if (this.sessionId && this.proc) return Promise.resolve(this.sessionId)
    if (this.pendingSession) return this.pendingSession
    const generation = this.sessionGeneration
    const pending = this.createSession().then(
      (id) => {
        if (generation === this.sessionGeneration) {
          this.sessionId = id
        }
        if (this.pendingSession === pending) this.pendingSession = undefined
        return id
      },
      (error) => {
        if (this.pendingSession === pending) this.pendingSession = undefined
        throw error
      }
    )
    this.pendingSession = pending
    return pending
  }

  async start(text: string): Promise<string> {
    const id = randomUUID()
    this.runs.set(id, {
      id,
      text,
      status: 'running',
      output: '',
      stopRequested: false,
      queue: [],
      done: false,
      startedTools: new Set(),
      completedTools: new Set(),
      segmentText: ''
    })
    for (const old of this.runs.keys()) {
      if (this.runs.size > MAX_RUNS) this.runs.delete(old)
    }
    return id
  }

  async *events(id: string, signal?: AbortSignal): AsyncGenerator<SseEvent> {
    const run = this.runs.get(id)
    if (!run) throw new Error('Unknown run')
    this.activeRun = run

    const onAbort = () => {
      const wake = run.waiter
      run.waiter = undefined
      wake?.()
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    void this.executeRun(run)

    try {
      while (true) {
        while (run.queue.length > 0) {
          yield run.queue.shift()!
        }
        if (run.done || signal?.aborted) return
        await new Promise<void>((resolve) => {
          run.waiter = resolve
        })
      }
    } finally {
      signal?.removeEventListener('abort', onAbort)
      if (run.done && this.activeRun === run) this.activeRun = undefined
    }
  }

  async stop(id: string): Promise<void> {
    const run = this.runs.get(id)
    if (!run || run.done) return
    run.stopRequested = true
    if (run.sessionId && this.proc) {
      this.proc.conn.notify('session/cancel', { sessionId: run.sessionId })
    }
    if (!run.cancelTimer) {
      run.cancelTimer = setTimeout(() => {
        if (run.done) return
        this.finishRun(run, 'cancelled', { data: { event: 'run.cancelled', run_id: run.id } })
        this.killProcess()
      }, this.cancelGraceMs)
      run.cancelTimer.unref?.()
    }
  }

  async status(id: string): Promise<Record<string, unknown>> {
    const run = this.runs.get(id)
    return { run_id: id, status: run?.status ?? 'failed', output: run?.output ?? '' }
  }

  dispose(): void {
    this.killProcess()
    for (const run of this.runs.values()) {
      if (!run.done) {
        this.finishRun(run, 'cancelled', { data: { event: 'run.cancelled', run_id: run.id } })
      }
    }
  }

  private ensureProcess(): Promise<ManagedProcess> {
    if (this.proc) return Promise.resolve(this.proc)
    if (this.pendingProc) return this.pendingProc
    const generation = this.processGeneration
    const pending = this.spawnProcess(generation).then(
      (proc) => {
        if (generation === this.processGeneration) {
          this.proc = proc
        }
        if (this.pendingProc === pending) this.pendingProc = undefined
        return proc
      },
      (error) => {
        if (this.pendingProc === pending) this.pendingProc = undefined
        throw error
      }
    )
    this.pendingProc = pending
    return pending
  }

  private async spawnProcess(generation: number): Promise<ManagedProcess> {
    const child = spawn(this.command, this.args, {
      cwd: this.workspace,
      windowsHide: true,
      stdio: 'pipe',
      shell: false
    })
    this.spawningChild = child
    child.stderr.resume()
    child.stderr.on('error', () => {})

    try {
      // Wait for spawn vs error first so ENOENT never races with pipe close/EPIPE.
      await new Promise<void>((resolve, reject) => {
        const onSpawn = () => {
          child.off('error', onError)
          resolve()
        }
        const onError = (err: Error) => {
          child.off('spawn', onSpawn)
          reject(err)
        }
        child.once('spawn', onSpawn)
        child.once('error', onError)
      })
    } finally {
      if (this.spawningChild === child) this.spawningChild = undefined
    }

    if (generation !== this.processGeneration) {
      safeKill(child)
      throw new ConnectionClosedError('ACP process disposed during startup')
    }

    const conn = new AcpConnection({ input: child.stdin, output: child.stdout })
    const proc: ManagedProcess = { child, conn }

    child.on('error', (err) => conn.close(err))
    child.on('exit', () => conn.close())
    conn.onClose(() => this.handleProcessClosed(proc))
    conn.onNotification((method, params) => this.handleNotification(method, params))
    conn.onRequest((method, params) => this.handleAgentRequest(method, params))

    try {
      await conn.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false
        }
      })
    } catch (error) {
      conn.close()
      safeKill(child)
      throw error
    }

    if (generation !== this.processGeneration) {
      conn.close()
      safeKill(child)
      throw new ConnectionClosedError('ACP process disposed during initialize')
    }

    return proc
  }

  private async createSession(): Promise<string> {
    const { conn } = await this.ensureProcess()
    const params: Record<string, unknown> = { cwd: this.workspace, mcpServers: [] }
    if (this.system && this.system.trim()) {
      params._meta = { antigravity: { systemPrompt: { append: this.system } } }
    }
    const created = (await conn.request('session/new', params)) as Record<string, unknown> | undefined
    const sessionId = typeof created?.sessionId === 'string' ? created.sessionId : ''
    if (!sessionId) throw new Error('Invalid ACP session response')

    if (this.model) {
      await conn.request('session/set_model', { sessionId, modelId: this.model })
    }
    if (this.effort) {
      await conn.request('session/set_config_option', {
        sessionId,
        configId: 'thought_level',
        value: this.effort
      })
    }
    if (this.mode && this.mode !== 'default') {
      const modesObj =
        created?.modes && typeof created.modes === 'object'
          ? (created.modes as Record<string, unknown>)
          : undefined
      const availableModes = Array.isArray(modesObj?.availableModes) ? modesObj.availableModes : []
      const autoUnavailable =
        this.mode === 'auto' &&
        availableModes.length > 0 &&
        !availableModes.some(
          (entry) => entry && typeof entry === 'object' && (entry as Record<string, unknown>).id === 'auto'
        )
      if (!autoUnavailable) {
        await conn.request('session/set_mode', { sessionId, modeId: this.mode })
      }
    }

    return sessionId
  }

  private async executeRun(run: Run): Promise<void> {
    try {
      const sessionId = await this.prepareSession()
      run.sessionId = sessionId
      if (run.done) return
      if (run.stopRequested) {
        this.finishRun(run, 'cancelled', { data: { event: 'run.cancelled', run_id: run.id } })
        return
      }
      const conn = this.proc?.conn
      if (!conn) throw new ConnectionClosedError()

      const result = (await conn.request('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: run.text }]
      })) as Record<string, unknown> | undefined

      if (run.done) return
      const stopReason = typeof result?.stopReason === 'string' ? result.stopReason : ''
      if (stopReason === 'end_turn' || stopReason === 'max_tokens' || stopReason === 'max_turn_requests') {
        run.output = run.segmentText
        this.finishRun(run, 'completed', {
          data: { event: 'run.completed', run_id: run.id, output: run.output }
        })
      } else if (stopReason === 'cancelled') {
        this.finishRun(run, 'cancelled', { data: { event: 'run.cancelled', run_id: run.id } })
      } else if (stopReason === 'refusal') {
        this.finishRun(run, 'failed', {
          data: { event: 'run.failed', run_id: run.id, orb_notice: 'Antigravity declined this request.' }
        })
      } else {
        this.finishRun(run, 'failed', {
          data: {
            event: 'run.failed',
            run_id: run.id,
            orb_notice: `Antigravity reported an error: Unexpected stop reason (${stopReason || 'unknown'}).`
          }
        })
      }
    } catch (error) {
      if (run.done) return
      this.finishRun(run, 'failed', {
        data: { event: 'run.failed', run_id: run.id, orb_notice: formatFailureNotice(error) }
      })
    }
  }

  private handleNotification(method: string, params: unknown): void {
    if (method !== 'session/update') return
    const run = this.activeRun
    if (!run || run.done) return
    if (!params || typeof params !== 'object') return
    const p = params as Record<string, unknown>
    if (typeof p.sessionId !== 'string' || p.sessionId !== run.sessionId) return
    const update = p.update
    if (!update || typeof update !== 'object') return
    const u = update as Record<string, unknown>
    const kind = u.sessionUpdate

    if (kind === 'agent_message_chunk') {
      const content = u.content
      if (content && typeof content === 'object') {
        const c = content as Record<string, unknown>
        if (c.type === 'text' && typeof c.text === 'string' && c.text.length > 0) {
          run.segmentText += c.text
          this.enqueue(run, { data: { event: 'message.delta', run_id: run.id, delta: c.text } })
        }
      }
      return
    }

    if (kind === 'agent_thought_chunk') {
      return
    }

    if (kind === 'tool_call') {
      const toolCallId = typeof u.toolCallId === 'string' ? u.toolCallId : ''
      if (!toolCallId || run.startedTools.has(toolCallId)) return
      run.startedTools.add(toolCallId)
      run.segmentText = ''
      const tool =
        typeof u.name === 'string' && u.name
          ? u.name
          : typeof u.title === 'string' && u.title
            ? u.title
            : 'tool'
      this.enqueue(run, { data: { event: 'tool.started', run_id: run.id, tool } })
      return
    }

    if (kind === 'tool_call_update') {
      const toolCallId = typeof u.toolCallId === 'string' ? u.toolCallId : ''
      const status = u.status
      if (
        toolCallId &&
        (status === 'completed' || status === 'failed') &&
        run.startedTools.has(toolCallId) &&
        !run.completedTools.has(toolCallId)
      ) {
        run.completedTools.add(toolCallId)
        this.enqueue(run, { data: { event: 'tool.completed', run_id: run.id } })
      }
    }
  }

  private handleAgentRequest(method: string, params: unknown): unknown {
    if (method !== 'session/request_permission') {
      throw new AcpError(METHOD_NOT_FOUND, `Method not found: ${method}`)
    }
    // Temporary until P2 adds approval cards: always reject permission requests using reject_once (or cancel).
    const options =
      params && typeof params === 'object' && Array.isArray((params as Record<string, unknown>).options)
        ? ((params as Record<string, unknown>).options as unknown[])
        : []
    const rejectOnce = options.find(
      (opt): opt is { optionId: string; kind: string } =>
        Boolean(opt) &&
        typeof opt === 'object' &&
        (opt as Record<string, unknown>).kind === 'reject_once' &&
        typeof (opt as Record<string, unknown>).optionId === 'string'
    )
    if (rejectOnce) {
      return { outcome: { outcome: 'selected', optionId: rejectOnce.optionId } }
    }
    return { outcome: { outcome: 'cancelled' } }
  }

  private handleProcessClosed(proc: ManagedProcess): void {
    if (this.proc === proc) {
      this.proc = undefined
      this.resetSession()
    }
  }

  private killProcess(): void {
    this.processGeneration++
    this.resetSession()
    const proc = this.proc
    this.proc = undefined
    this.pendingProc = undefined
    if (proc) {
      proc.conn.close()
      safeKill(proc.child)
    }
    if (this.spawningChild) {
      const child = this.spawningChild
      this.spawningChild = undefined
      safeKill(child)
    }
  }

  private enqueue(run: Run, event: SseEvent): void {
    if (run.done) return
    run.queue.push(event)
    const wake = run.waiter
    run.waiter = undefined
    wake?.()
  }

  private finishRun(run: Run, status: 'completed' | 'cancelled' | 'failed', event: SseEvent): void {
    if (run.done) return
    clearTimeout(run.cancelTimer)
    run.cancelTimer = undefined
    run.status = status
    run.done = true
    run.queue.push(event)
    if (this.activeRun === run) this.activeRun = undefined
    const wake = run.waiter
    run.waiter = undefined
    wake?.()
  }
}
