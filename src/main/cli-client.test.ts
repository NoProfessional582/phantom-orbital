import { expect, test, vi } from 'vitest'
import { ChatController } from './chat-controller'
import { CliClient } from './cli-client'

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  const fixture = `
    const assert = require('node:assert/strict')
    const [command, ...args] = process.argv.slice(1)
    const codex = command === 'fixture-codex'
    const session = '0199a213-81c0-7800-8aa1-bbab2a035a53'
    const resumed = args.includes('resume') || args.includes('--resume')
    const accounts = process.env.ORBITAL_ACCOUNT_REQUEST_TOKEN === 'fake-one-turn-token'
    const emit = value => console.log(JSON.stringify(value))
    assert.equal(resumed, args.includes(session))
    assert.equal(args[args.indexOf('--model') + 1], 'orb-test-model')
    if (codex) {
      assert(args.includes('sandbox_mode="read-only"'))
      assert(args.includes('approval_policy="never"'))
      assert(args.includes('developer_instructions=' + JSON.stringify('Speak plainly.\\nBe brief.')))
      assert.equal(args.at(-1), '-')
      if (accounts) {
        assert(args.includes('--ephemeral'))
        assert(args.includes('mcp_servers.orbital_accounts.url="http://127.0.0.1:9876/mcp"'))
        assert(args.includes('mcp_servers.orbital_accounts.bearer_token_env_var="ORBITAL_ACCOUNT_REQUEST_TOKEN"'))
        assert(args.includes('mcp_servers.orbital_accounts.enabled_tools=["list_calendars"]'))
      }
    } else {
      assert(args.includes('--restricted'))
      assert(args.includes('--strict-mcp-config'))
      assert.equal(args[args.indexOf('--tools') + 1], accounts ? '' : 'Read,Glob,Grep')
      assert.equal(args[args.indexOf('--append-system-prompt') + 1], 'Speak plainly.\\nBe brief.')
      if (accounts) {
        assert(args.includes('--no-session-persistence'))
        assert.equal(args[args.indexOf('--allowedTools') + 1], 'mcp__orbital_accounts__list_calendars')
        assert.equal(JSON.parse(args[args.indexOf('--mcp-config') + 1]).mcpServers.orbital_accounts.headers.Authorization, 'Bearer $' + '{ORBITAL_ACCOUNT_REQUEST_TOKEN}')
      }
    }
    if (accounts) assert(!resumed && !args.some(arg => arg.includes('fake-one-turn-token')))
    let input = ''
    process.stdin.setEncoding('utf8').on('data', chunk => { input += chunk })
    process.stdin.on('end', () => {
      if (input === 'auth error') {
        const result = 'Please sign in. Private detail must stay out of the caption.'
        if (codex) emit({ type: 'turn.failed', error: { message: result } })
        else emit({ type: 'result', subtype: 'success', is_error: true, result })
        process.exitCode = 1
        return
      }
      if (input === 'partial failure') {
        if (codex) emit({ type: 'item.completed', item: { type: 'agent_message', text: 'Unconfirmed' } })
        else emit({ type: 'assistant', message: { content: [{ type: 'text', text: 'Unconfirmed' }] } })
        return
      }
      const result = (resumed ? 'follow-up: ' : 'fresh: ') + input
      if (codex) {
        emit({ type: 'thread.started', thread_id: session })
        emit({ type: 'item.completed', item: { type: 'agent_message', text: 'Interim private text' } })
        emit({ type: 'item.started', item: { type: 'command_execution' } })
      } else {
        emit({ type: 'assistant', message: { content: [{ type: 'text', text: 'Interim private text' }, { type: 'tool_use' }] } })
      }
      if (input === 'wait') { setInterval(() => {}, 1000); return }
      if (codex) {
        emit({ type: 'item.completed', item: { type: 'command_execution', aggregated_output: 'Private tool output' } })
        emit({ type: 'item.completed', item: { type: 'agent_message', text: result } })
        emit({ type: 'turn.completed' })
      } else {
        emit({ type: 'user', message: { content: [{ type: 'tool_result', content: 'Private tool output' }] } })
        process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: session, result }))
      }
    })`
  return {
    ...actual,
    spawn: (command: string, args: string[], options: Parameters<typeof actual.spawn>[2]) => command.startsWith('fixture-')
      ? actual.spawn(process.execPath, ['-e', fixture, '--', command, ...args], options)
      : actual.spawn(command, args, options)
  }
})

function client(type: 'codex' | 'claude-code', useAccounts = false) {
  return new CliClient({ type, command: `fixture-${type}`, workspace: process.cwd(), model: 'orb-test-model', system: 'Speak plainly.\nBe brief.',
    accounts: useAccounts ? { url: 'http://127.0.0.1:9876/mcp', token: 'fake-one-turn-token', tools: ['list_calendars'] } : undefined })
}

test.each(['codex', 'claude-code'] as const)('%s connects scoped MCP without putting the token in arguments or resuming the session', async type => {
  const chat = new ChatController(client(type, true), () => {})
  await chat.submit('calendar request')
  expect(chat.snapshot.answer).toBe('fresh: calendar request')
  await chat.submit('second fixture turn')
  expect(chat.snapshot.answer).toBe('fresh: second fixture turn')
})

test.each(['codex', 'claude-code'] as const)('%s keeps the thread across account-access turns in both directions', async type => {
  const chat = new ChatController(client(type), () => {})
  let accessTurns = 0
  chat.openConnectedTurn = () => accessTurns-- > 0 ? Promise.resolve({ client: client(type, true), cancel() {}, finish() {} }) : undefined
  await chat.submit("What's the weather like?")
  expect(chat.snapshot.answer).toBe("fresh: What's the weather like?")
  // Account access on: the isolated session is told what came before.
  accessTurns = 1
  await chat.submit('Murrieta, CA')
  expect(chat.snapshot.answer).toMatch(/^fresh: Earlier in this conversation/)
  expect(chat.snapshot.answer).toContain("User: What's the weather like?\nAssistant: fresh: What's the weather like?")
  expect(chat.snapshot.answer.endsWith('\nMurrieta, CA')).toBe(true)
  // Access off again: the resumed main session catches up on the turn it missed, once.
  await chat.submit('And tomorrow?')
  expect(chat.snapshot.answer).toMatch(/^follow-up: Earlier in this conversation/)
  expect(chat.snapshot.answer).toContain('User: Murrieta, CA')
  await chat.submit('Thanks')
  expect(chat.snapshot.answer).toBe('follow-up: Thanks')
  await chat.newConversation()
  accessTurns = 1
  await chat.submit('New topic')
  expect(chat.snapshot.answer).toBe('fresh: New topic')
})

test.each(['codex', 'claude-code'] as const)('%s delivers final text for voice and text, resumes, and resets', async type => {
  const backend = client(type)
  const states: string[] = []
  const answers: string[] = []
  const chat = new ChatController(backend, snapshot => {
    states.push(snapshot.state)
    answers.push(snapshot.answer)
  })
  const prompt = '--literal flag & café\nsecond line'
  await chat.submit(prompt, 'voice')
  expect(states).toContain('working')
  expect(answers.join('')).not.toMatch(/private/i)
  expect(chat.snapshot.answer).toBe(`fresh: ${prompt}`)
  expect(chat.snapshot.speech).toMatchObject({ phase: 'complete', text: `fresh: ${prompt}` })
  await chat.submit('next', 'text')
  expect(chat.snapshot.answer).toBe('follow-up: next')
  await chat.newConversation()
  await chat.submit('next')
  expect(chat.snapshot.answer).toBe('fresh: next')
})

test.each(['codex', 'claude-code'] as const)('%s reports missing completion and authentication failures without displaying raw output', async type => {
  const chat = new ChatController(client(type), () => {})
  await chat.submit('partial failure')
  expect(chat.snapshot).toMatchObject({ state: 'offline', busy: false, answer: '' })
  await chat.submit('auth error')
  expect(chat.snapshot).toMatchObject({ state: 'offline', busy: false, answer: '' })
  expect(chat.snapshot.notice).toContain(type === 'codex' ? 'codex login' : 'claude auth login')
  expect(chat.snapshot.notice).not.toContain('Private detail')
})

test('Stop waits for the process and clears the interrupted conversation', async () => {
  const backend = client('codex')
  const chat = new ChatController(backend, () => {})
  try {
    await chat.submit('first')
    const submit = chat.submit('wait')
    await vi.waitFor(() => expect(chat.snapshot.state).toBe('working'))
    await chat.stop()
    await submit
    expect(chat.snapshot).toMatchObject({ state: 'idle', busy: false, notice: 'Stopped.' })
    await chat.submit('next')
    expect(chat.snapshot.answer).toBe('fresh: next')
  } finally { backend.dispose() }
})

test.each([
  ['orb-test-missing-executable', undefined, 'harness.command'],
  [process.execPath, 'Invalid\0argument', 'Claude Code could not finish']
])('CLI launch errors release the conversation and show a local notice', async (command, system, notice) => {
  const backend = new CliClient({ type: 'claude-code', command, workspace: process.cwd(), system })
  const chat = new ChatController(backend, () => {})
  await chat.submit('test')
  expect(chat.snapshot).toMatchObject({ state: 'offline', busy: false, notice: expect.stringContaining(notice) })
})
