import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { Readable } from 'node:stream'
import type { CliHarnessConfig } from './orb-config'
import type { SseEvent } from './sse'
import { ACCOUNTS_SERVER, ACCOUNTS_TOKEN_ENV, type AccountMcpConfig } from './connected-accounts/mcp'

type CliOptions = Pick<CliHarnessConfig, 'type' | 'command' | 'model'> & { workspace: string; system?: string; accounts?: AccountMcpConfig }
type Status = 'running' | 'completed' | 'cancelled' | 'failed'
type Run = { id: string; text: string; status: Status; output: string; child?: ChildProcessWithoutNullStreams; stopping?: boolean }
type Message = Record<string, unknown>
type Reply = { sessionId?: string; output: string; completed: boolean; failure: string }

const MAX_LINE = 2 * 1024 * 1024
const MAX_REPLY = 100_000
const MAX_RUNS = 10
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const CODEX_TOOLS = new Set(['command_execution', 'file_change', 'mcp_tool_call', 'web_search', 'collab_tool_call'])

function cliArgs({ type, model, system, accounts }: CliOptions, sessionId?: string): string[] {
  if (type === 'claude-code') {
    return [
      '--print', '--output-format', 'stream-json', '--verbose', '--restricted', '--strict-mcp-config',
      '--permission-mode', 'dontAsk', '--permission-prompts', 'none', '--tools', accounts ? '' : 'Read,Glob,Grep',
      ...(accounts ? [
        '--no-session-persistence', '--mcp-config', JSON.stringify({ mcpServers: { [ACCOUNTS_SERVER]: {
          type: 'http', url: accounts.url, headers: { Authorization: 'Bearer ${' + ACCOUNTS_TOKEN_ENV + '}' },
        } } }),
        '--allowedTools', accounts.tools.map(tool => `mcp__${ACCOUNTS_SERVER}__${tool}`).join(','),
      ] : []),
      ...(model ? ['--model', model] : []),
      ...(system ? ['--append-system-prompt', system] : []),
      ...(sessionId ? ['--resume', sessionId] : [])
    ]
  }
  return [
    'exec', ...(sessionId ? ['resume'] : []), '--json', '--skip-git-repo-check',
    '--ignore-user-config', '--ignore-rules', '--disable', 'apps', '--disable', 'hooks',
    '-c', 'sandbox_mode="read-only"', '-c', 'approval_policy="never"',
    ...(accounts ? [
      '--ephemeral', '-c', 'features.shell_tool=false', '-c', 'web_search="disabled"',
      '-c', `mcp_servers.${ACCOUNTS_SERVER}.url=${JSON.stringify(accounts.url)}`,
      '-c', `mcp_servers.${ACCOUNTS_SERVER}.bearer_token_env_var=${JSON.stringify(ACCOUNTS_TOKEN_ENV)}`,
      '-c', `mcp_servers.${ACCOUNTS_SERVER}.enabled_tools=${JSON.stringify(accounts.tools)}`,
      '-c', `mcp_servers.${ACCOUNTS_SERVER}.required=true`,
    ] : []),
    ...(model ? ['--model', model] : []),
    ...(system ? ['-c', `developer_instructions=${JSON.stringify(system)}`] : []),
    ...(sessionId ? [sessionId] : []), '-'
  ]
}

function record(value: unknown): Message | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Message : undefined
}

async function* jsonLines(stream: Readable): AsyncGenerator<Message> {
  let buffer = ''
  function parse(line: string) {
    if (line.length > MAX_LINE) throw new Error('CLI event too large')
    if (!line.trim()) return
    const event = record(JSON.parse(line))
    if (!event) throw new Error('Invalid CLI event')
    return event
  }
  for await (const chunk of stream.setEncoding('utf8')) {
    buffer += chunk
    let end: number
    while ((end = buffer.indexOf('\n')) !== -1) {
      const event = parse(buffer.slice(0, end))
      buffer = buffer.slice(end + 1)
      if (event) yield event
    }
    if (buffer.length > MAX_LINE) throw new Error('CLI event too large')
  }
  const event = parse(buffer)
  if (event) yield event
}

function readCodex(message: Message, reply: Reply): string | undefined {
  const item = record(message.item)
  if (message.type === 'thread.started' && typeof message.thread_id === 'string' && UUID.test(message.thread_id)) {
    reply.sessionId = message.thread_id
  } else if (message.type === 'turn.completed') {
    reply.completed = true
  } else if (message.type === 'turn.failed' || message.type === 'error') {
    const detail = record(message.error)?.message ?? message.message
    if (typeof detail === 'string') reply.failure = detail.slice(0, 4096)
  } else if (message.type === 'item.completed' && item?.type === 'agent_message' && typeof item.text === 'string') {
    reply.output = item.text.slice(0, MAX_REPLY)
  } else if (typeof item?.type === 'string' && CODEX_TOOLS.has(item.type)) {
    if (message.type === 'item.started') {
      reply.output = ''
      return 'tool.started'
    }
    if (message.type === 'item.completed') return 'tool.completed'
  }
}

function* readClaude(message: Message, reply: Reply): Generator<string> {
  if (message.parent_tool_use_id) return
  if (message.type === 'result') {
    const result = typeof message.result === 'string' ? message.result : ''
    if (message.subtype === 'success' && message.is_error === false) {
      reply.completed = true
      reply.output = result.slice(0, MAX_REPLY)
      if (typeof message.session_id === 'string' && UUID.test(message.session_id)) reply.sessionId = message.session_id
    } else {
      const errors = Array.isArray(message.errors) ? message.errors.filter(error => typeof error === 'string').join(' ') : ''
      reply.failure = (result || errors).slice(0, 4096)
    }
    return
  }
  const content = record(message.message)?.content
  if (Array.isArray(content)) for (const block of content) {
    const kind = record(block)?.type
    if (message.type === 'assistant' && kind === 'tool_use') yield 'tool.started'
    if (message.type === 'user' && kind === 'tool_result') yield 'tool.completed'
  }
}

function killProcess(child: ChildProcessWithoutNullStreams): void {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32') {
    // The native CLI may have subprocesses with inherited pipes.
    const taskkill = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe')
    execFile(taskkill, ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, timeout: 3000 }, error => {
      if (error && child.exitCode === null && child.signalCode === null) child.kill()
    })
  } else {
    try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') }
  }
}

/** Adapt the CLIs' headless output to the same turn lifecycle used by text and voice. */
export class CliClient {
  private readonly runs = new Map<string, Run>()
  private activeRun?: Run
  private sessionId?: string

  constructor(private readonly options: CliOptions) {}

  resetSession(): void { this.sessionId = undefined }

  async start(text: string): Promise<string> {
    if (this.activeRun?.status === 'running') throw new Error('A CLI run is already active')
    const run: Run = { id: randomUUID(), text, status: 'running', output: '' }
    this.activeRun = run
    this.runs.set(run.id, run)
    for (const old of this.runs.keys()) if (this.runs.size > MAX_RUNS) this.runs.delete(old)
    return run.id
  }

  async *events(id: string, signal?: AbortSignal): AsyncGenerator<SseEvent> {
    const run = this.runs.get(id)
    if (!run) throw new Error('Unknown run')
    if (run.status === 'cancelled' || signal?.aborted) {
      this.cancel(run)
      yield { data: { event: 'run.cancelled', run_id: id } }
      return
    }
    if (run.child || run.status !== 'running') throw new Error('CLI output is already consumed')

    let child: ChildProcessWithoutNullStreams
    try {
      child = spawn(this.options.command, cliArgs(this.options, this.sessionId), {
        cwd: this.options.workspace, windowsHide: true, shell: false, detached: process.platform !== 'win32',
        ...(this.options.accounts ? { env: { ...process.env, [ACCOUNTS_TOKEN_ENV]: this.options.accounts.token } } : {}),
      })
    } catch {
      this.resetSession()
      run.status = 'failed'
      yield { data: { event: 'run.failed', run_id: id, orb_notice: this.failureNotice(undefined, '') } }
      return
    }
    run.child = child
    let spawnError: NodeJS.ErrnoException | undefined
    child.on('error', error => { spawnError = error })
    child.stdin.on('error', () => {}) // The CLI can exit before consuming stdin.
    let stderr = ''
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-4096) })
    child.stderr.on('error', () => {})
    const exit = new Promise<number | null>(resolve => child.once('close', resolve))
    const onAbort = () => this.cancel(run)
    signal?.addEventListener('abort', onAbort, { once: true })
    child.stdin.end(run.text)

    const reply: Reply = { sessionId: this.sessionId, output: '', completed: false, failure: '' }
    try {
      try {
        for await (const message of jsonLines(child.stdout)) {
          if (run.stopping) break
          if (this.options.type === 'codex') {
            const event = readCodex(message, reply)
            if (event) yield { data: { event, run_id: id } }
          } else {
            for (const event of readClaude(message, reply)) yield { data: { event, run_id: id } }
          }
        }
      } catch {
        reply.completed = false
        if (!run.stopping) killProcess(child)
      }
      const exitCode = await exit
      if (run.stopping) {
        this.resetSession()
        run.status = 'cancelled'
        yield { data: { event: 'run.cancelled', run_id: id } }
      } else if (exitCode === 0 && reply.completed && (reply.sessionId || this.options.accounts)) {
        this.sessionId = this.options.accounts ? undefined : reply.sessionId
        run.status = 'completed'
        run.output = reply.output
        yield { data: { event: 'run.completed', run_id: id, output: run.output } }
      } else {
        this.resetSession()
        run.status = 'failed'
        yield { data: { event: 'run.failed', run_id: id, orb_notice: this.failureNotice(spawnError, `${reply.failure}\n${stderr}`) } }
      }
    } finally {
      signal?.removeEventListener('abort', onAbort)
      if (run.status === 'running') {
        this.cancel(run)
        await exit
        this.resetSession()
        run.status = 'cancelled'
      }
      run.child = undefined
    }
  }

  async stop(id: string): Promise<void> {
    const run = this.runs.get(id)
    if (run) this.cancel(run)
  }

  async status(id: string): Promise<Record<string, unknown>> {
    const run = this.runs.get(id)
    return { run_id: id, status: run?.status ?? 'failed', output: run?.output ?? '' }
  }

  dispose(): void {
    if (this.activeRun) this.cancel(this.activeRun)
  }

  private cancel(run: Run): void {
    if (run.status !== 'running' || run.stopping) return
    run.stopping = true
    if (run.child) killProcess(run.child)
    else run.status = 'cancelled'
  }

  private failureNotice(error: NodeJS.ErrnoException | undefined, details: string): string {
    const claude = this.options.type === 'claude-code'
    const label = claude ? 'Claude Code' : 'Codex'
    const login = claude ? 'claude auth login' : 'codex login'
    if (error?.code === 'ENOENT') return `${label} CLI or workspace not found. Check harness.command and harness.workspace in orb.config.json.`
    if (/\b401\b|not logged in|please (?:run \/login|log in|sign in)|authentication (?:failed|required)|invalid api key|missing (?:api key|credentials)/i.test(details)) {
      return `${label} authentication failed. Run ${login} in a terminal.`
    }
    if (/unexpected argument|unknown option|unknown feature/i.test(details)) return `Update the ${label} CLI to use it with Orbital.`
    return `${label} could not finish the reply. Check the CLI in a terminal and any model or workspace settings in orb.config.json.`
  }
}
