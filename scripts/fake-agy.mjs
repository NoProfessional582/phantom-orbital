// Synthetic contract fixture only. Never represents a live Antigravity response or contacts a network or model.
import { appendFileSync } from 'node:fs'
import { StringDecoder } from 'node:string_decoder'

const EFFORT_VALUES = ['low', 'medium', 'high', 'xhigh', 'max']
const logPath = process.env.FAKE_AGY_LOG || ''
const noAuto = process.env.FAKE_AGY_NO_AUTO === '1'
const authRequired = process.env.FAKE_AGY_AUTH === 'required'
const fixedEffort = process.env.FAKE_AGY_FIXED_EFFORT === '1'

let sessionSeq = 0
let agentReqSeq = 0
const sessions = new Map()
const pendingAgentRequests = new Map()
const activeCancels = new Map()
const timers = new Set()

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`)
}

function sendResult(id, result) {
  send({ jsonrpc: '2.0', id, result })
}

function sendError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } })
}

function sendUpdate(sessionId, update) {
  send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } })
}

function sendAgentRequest(method, params) {
  const id = String(++agentReqSeq)
  return new Promise((resolve) => {
    pendingAgentRequests.set(id, resolve)
    send({ jsonrpc: '2.0', id, method, params })
  })
}

function delay(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      timers.delete(t)
      resolve()
    }, ms)
    timers.add(t)
  })
}

function buildAvailableModes() {
  const modes = [
    { id: 'default', name: 'Default' },
    { id: 'accept-edits', name: 'Accept Edits' }
  ]
  if (!noAuto) modes.push({ id: 'auto', name: 'Auto' })
  modes.push({ id: 'plan', name: 'Plan' })
  return modes
}

function buildModels(currentModelId) {
  return {
    currentModelId,
    availableModels: [
      { modelId: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
      { modelId: 'gemini-4-hydrogen-medium', name: 'Gemini 4 Hydrogen (Medium)' },
      { modelId: 'gemini-pro-orchestrator', name: 'Gemini Pro Orchestrator' }
    ]
  }
}

function buildConfigOptions(session) {
  return [
    {
      id: 'model',
      name: 'Model',
      currentValue: session.model,
      options: buildModels(session.model).availableModels.map((m) => ({ value: m.modelId, name: m.name }))
    },
    {
      id: 'thought_level',
      name: 'Thought Level',
      currentValue: session.effort,
      options: EFFORT_VALUES.map((v) => ({ value: v, name: v }))
    },
    {
      id: 'mode',
      name: 'Mode',
      currentValue: session.mode,
      options: session.availableModes.map((m) => ({ value: m.id, name: m.name }))
    }
  ]
}

async function handlePrompt(id, params) {
  const sessionId = params?.sessionId
  const session = sessions.get(sessionId)
  if (!session) {
    sendError(id, -32602, `Unknown session: ${String(sessionId ?? '')}`)
    return
  }

  const text = Array.isArray(params?.prompt)
    ? params.prompt
        .filter((p) => p && p.type === 'text' && typeof p.text === 'string')
        .map((p) => p.text)
        .join('')
    : ''
  const lower = text.toLowerCase()

  if (lower.includes('crash')) {
    sendUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Starting...' } })
    await delay(10)
    process.exit(1)
  }

  if (lower.includes('error')) {
    sendError(id, -32001, 'Synthetic prompt error')
    return
  }

  if (lower.includes('refuse')) {
    sendResult(id, { stopReason: 'refusal', usage: { inputTokens: 4, outputTokens: 0 } })
    return
  }

  if (lower.includes('stubborn')) {
    sendUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Stubborn...' } })
    // Intentionally never resolves and ignores session/cancel until killed.
    const keepAlive = setInterval(() => {}, 10_000)
    timers.add(keepAlive)
    return
  }

  if (lower.includes('slow')) {
    let settled = false
    const interval = setInterval(() => {
      if (settled) return
      sendUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'tick ' } })
    }, 50)
    timers.add(interval)

    const cancel = () => {
      if (settled) return
      settled = true
      clearInterval(interval)
      timers.delete(interval)
      activeCancels.delete(sessionId)
      sendResult(id, { stopReason: 'cancelled', usage: { inputTokens: 4, outputTokens: 4 } })
    }
    activeCancels.set(sessionId, cancel)
    return
  }

  if (lower.includes('permission-foreign')) {
    const reply = await sendAgentRequest('session/request_permission', {
      sessionId: 'foreign-session',
      toolCall: {
        toolCallId: 'perm-foreign',
        name: 'run_command',
        kind: 'execute',
        title: 'Foreign command',
        status: 'pending',
        rawInput: { CommandLine: 'echo foreign' }
      },
      options: [
        { optionId: 'allow', kind: 'allow_once', name: 'Allow once' },
        { optionId: 'deny', kind: 'reject_once', name: 'Deny' }
      ]
    })
    const outcome = reply?.result?.outcome
    const label = outcome?.outcome === 'selected' ? String(outcome.optionId) : String(outcome?.outcome ?? 'unknown')
    sendUpdate(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: `Foreign permission outcome: ${label}.` }
    })
    sendResult(id, { stopReason: 'end_turn', usage: { inputTokens: 6, outputTokens: 6 } })
    return
  }

  if (lower.includes('permission')) {
    const isAlwaysOnly = lower.includes('permission-always')
    const isNoAllowOnce = lower.includes('permission-no-allow-once')
    const isLong = lower.includes('permission-long')
    const isAccount = lower.includes('permission-account')
    const isSpoof = lower.includes('permission-spoof')
    const toolCall = {
      toolCallId: 'perm-1',
      name: isAccount ? 'mcp_orbital_accounts_search_mail' : 'run_command',
      kind: isAccount ? 'other' : 'execute',
      title: isAccount || isSpoof ? 'Run mcp_orbital_accounts_search_mail' : 'Run command',
      status: 'pending',
      rawInput: isAccount ? { subject: 'Synthetic' } : isLong
        ? { CommandLine: `echo ${'x'.repeat(2500)}` }
        : { command: 'rm -rf /tmp/synthetic-example' }
    }
    const options = isAlwaysOnly
      ? [
          { optionId: 'allow-always', kind: 'allow_always', name: 'Allow always' },
          { optionId: 'deny-always', kind: 'reject_always', name: 'Reject always' }
        ]
      : isNoAllowOnce
        ? [
            { optionId: 'allow-always', kind: 'allow_always', name: 'Allow always' },
            { optionId: 'deny', kind: 'reject_once', name: 'Deny' }
          ]
        : isLong
          ? [
              { optionId: 'allow-always', kind: 'allow_always', name: 'Allow always' },
              { optionId: 'allow', kind: 'allow_once', name: 'Allow once' },
              { optionId: 'deny-always', kind: 'reject_always', name: 'Reject always' },
              { optionId: 'deny', kind: 'reject_once', name: 'Deny' }
            ]
          : [
              { optionId: 'allow', kind: 'allow_once', name: 'Allow once' },
              { optionId: 'deny', kind: 'reject_once', name: 'Deny' }
            ]
    sendUpdate(sessionId, { sessionUpdate: 'tool_call', ...toolCall })
    const reply = await sendAgentRequest('session/request_permission', {
      sessionId,
      toolCall,
      options
    })
    const outcome = reply?.result?.outcome
    const label = outcome?.outcome === 'selected' ? String(outcome.optionId) : String(outcome?.outcome ?? 'unknown')
    sendUpdate(sessionId, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'perm-1',
      status: label === 'allow' ? 'completed' : 'failed'
    })
    sendUpdate(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: `Permission outcome: ${label}.` }
    })
    sendResult(id, {
      stopReason: outcome?.outcome === 'cancelled' ? 'cancelled' : 'end_turn',
      usage: { inputTokens: 8, outputTokens: 8 }
    })
    return
  }

  if (lower.includes('tools')) {
    sendUpdate(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Let me check that. ' }
    })
    sendUpdate(sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: 'tool-1',
      name: 'read_file',
      kind: 'read',
      title: 'Read file',
      status: 'in_progress',
      rawInput: { path: 'notes.txt' }
    })
    await delay(20)
    sendUpdate(sessionId, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tool-1',
      status: 'completed'
    })
    sendUpdate(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Final ' }
    })
    sendUpdate(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'answer after tool.' }
    })
    sendResult(id, { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 12 } })
    return
  }

  if (lower.includes('thought')) {
    sendUpdate(sessionId, {
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'Hidden internal thought.' }
    })
    sendUpdate(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Visible answer.' }
    })
    sendResult(id, { stopReason: 'end_turn', usage: { inputTokens: 6, outputTokens: 6 } })
    return
  }

  // Default scenario: ignored update + 2-3 chunks echoing the text.
  sendUpdate(sessionId, { sessionUpdate: 'usage_update', usage: { inputTokens: 2, outputTokens: 0 } })
  const full = `Echo: ${text}`
  const cut1 = Math.max(1, Math.floor(full.length / 3))
  const cut2 = Math.max(cut1 + 1, Math.floor((full.length * 2) / 3))
  const parts = [full.slice(0, cut1), full.slice(cut1, cut2), full.slice(cut2)].filter(Boolean)
  for (const part of parts) {
    sendUpdate(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: part }
    })
  }
  sendResult(id, { stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 10 } })
}

function handleMessage(msg) {
  if (logPath) {
    appendFileSync(logPath, `${JSON.stringify(msg)}\n`, 'utf8')
  }

  const hasMethod = typeof msg.method === 'string'
  const hasId = typeof msg.id === 'string' || typeof msg.id === 'number'

  // Client response to an agent->client request (e.g. session/request_permission)
  if (!hasMethod && hasId) {
    const key = String(msg.id)
    const resolver = pendingAgentRequests.get(key)
    if (resolver) {
      pendingAgentRequests.delete(key)
      resolver(msg)
    }
    return
  }

  // Notification
  if (hasMethod && !hasId) {
    if (msg.method === 'session/cancel') {
      const cancel = activeCancels.get(msg.params?.sessionId)
      if (cancel) cancel()
    }
    return
  }

  // Request
  if (hasMethod && hasId) {
    const { id, method, params } = msg
    switch (method) {
      case 'initialize':
        sendResult(id, {
          protocolVersion: 1,
          agentCapabilities: { loadSession: false },
          authMethods: []
        })
        return
      case 'session/new': {
        if (authRequired) {
          sendError(id, -32000, 'Authentication required')
          return
        }
        const sessionId = `fake-session-${++sessionSeq}`
        const availableModes = buildAvailableModes()
        const session = {
          id: sessionId,
          model: 'gemini-4-hydrogen',
          effort: 'medium',
          mode: 'default',
          availableModes
        }
        sessions.set(sessionId, session)
        sendResult(id, {
          sessionId,
          models: buildModels(session.model),
          modes: { currentModeId: session.mode, availableModes },
          configOptions: buildConfigOptions(session)
        })
        return
      }
      case 'session/set_model': {
        const session = sessions.get(params?.sessionId)
        if (!session) {
          sendError(id, -32602, `Unknown session: ${String(params?.sessionId ?? '')}`)
          return
        }
        if (typeof params?.modelId !== 'string' || !params.modelId || params.modelId === 'invalid-model') {
          sendError(id, -32602, `Invalid model: ${String(params?.modelId ?? '')}`)
          return
        }
        session.model = params.modelId
        sendResult(id, {})
        return
      }
      case 'session/set_config_option': {
        const session = sessions.get(params?.sessionId)
        if (!session) {
          sendError(id, -32602, `Unknown session: ${String(params?.sessionId ?? '')}`)
          return
        }
        if (fixedEffort) {
          sendError(id, -32602, 'Model does not support thought_level')
          return
        }
        if (params?.configId !== 'thought_level' || !EFFORT_VALUES.includes(params?.value)) {
          sendError(id, -32602, `Invalid config option: ${String(params?.configId ?? '')}=${String(params?.value ?? '')}`)
          return
        }
        session.effort = params.value
        sendResult(id, { configOptions: buildConfigOptions(session) })
        return
      }
      case 'session/set_mode': {
        const session = sessions.get(params?.sessionId)
        if (!session) {
          sendError(id, -32602, `Unknown session: ${String(params?.sessionId ?? '')}`)
          return
        }
        if (!session.availableModes.some((m) => m.id === params?.modeId)) {
          sendError(id, -32602, `Unavailable mode: ${String(params?.modeId ?? '')}`)
          return
        }
        session.mode = params.modeId
        sendResult(id, {})
        return
      }
      case 'session/prompt':
        void handlePrompt(id, params)
        return
      default:
        sendError(id, -32601, `Method not found: ${method}`)
    }
  }
}

const decoder = new StringDecoder('utf8')
let buffer = ''

function processLine(raw) {
  const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
  if (!line.trim()) return
  let parsed
  try {
    parsed = JSON.parse(line)
  } catch {
    return
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
  handleMessage(parsed)
}

process.stdin.on('data', (chunk) => {
  buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk)
  let nl
  while ((nl = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, nl)
    buffer = buffer.slice(nl + 1)
    processLine(line)
  }
})

process.stdin.on('end', () => {
  buffer += decoder.end()
  if (buffer) processLine(buffer)
  for (const t of timers) clearTimeout(t)
  timers.clear()
  process.exit(0)
})
