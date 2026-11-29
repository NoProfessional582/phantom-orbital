import { PassThrough } from 'node:stream'
import { describe, expect, test, vi } from 'vitest'
import { AcpConnection, AcpError, ConnectionClosedError } from './acp-connection'

function createPair() {
  const input = new PassThrough()
  const output = new PassThrough()
  const conn = new AcpConnection({ input, output })

  const sent: Record<string, unknown>[] = []
  let buf = ''
  input.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8')
    let idx: number
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx)
      buf = buf.slice(idx + 1)
      if (line) sent.push(JSON.parse(line) as Record<string, unknown>)
    }
  })

  return { input, output, conn, sent }
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

describe('AcpConnection', () => {
  test('resolves requests out of order and splits chunks including CRLF and UTF-8', async () => {
    const { output, conn, sent } = createPair()

    const p1 = conn.request('first', { a: 1 })
    const p2 = conn.request('second', { b: 2 })

    await flush()
    expect(sent).toEqual([
      { jsonrpc: '2.0', id: 1, method: 'first', params: { a: 1 } },
      { jsonrpc: '2.0', id: 2, method: 'second', params: { b: 2 } }
    ])

    // Reply to id 2 first, split across raw byte chunks (including a 2-byte UTF-8 char)
    const msg2 = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { text: 'café' } }) + '\r\n', 'utf8')
    const splitAt = msg2.indexOf(0xc3) + 1 // split right in the middle of 'é'
    output.write(msg2.subarray(0, splitAt))
    output.write(msg2.subarray(splitAt))

    // Then reply to id 1
    output.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: 'ok-1' }) + '\n')

    expect(await p2).toEqual({ text: 'café' })
    expect(await p1).toBe('ok-1')
  })

  test('rejects with AcpError carrying code and message on error reply', async () => {
    const { output, conn } = createPair()

    const p = conn.request('session/set_model', { modelId: 'nope' })
    await flush()

    output.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        error: { code: -32602, message: 'Invalid params', data: { field: 'modelId' } }
      }) + '\n'
    )

    await expect(p).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(AcpError)
      const acpErr = err as AcpError
      expect(acpErr.code).toBe(-32602)
      expect(acpErr.message).toBe('Invalid params')
      expect(acpErr.data).toEqual({ field: 'modelId' })
      return true
    })
  })

  test('sends notifications without an id and delivers incoming notifications', async () => {
    const { output, conn, sent } = createPair()
    const received: Array<{ method: string; params: unknown }> = []
    const unsub = conn.onNotification((method, params) => {
      received.push({ method, params })
    })

    conn.notify('session/cancel', { sessionId: 's1' })
    await flush()
    expect(sent).toEqual([{ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 's1' } }])

    output.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { delta: 'hi' } }) + '\n')
    await flush()
    expect(received).toEqual([{ method: 'session/update', params: { delta: 'hi' } }])

    unsub()
    output.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { delta: 'ignored' } }) + '\n')
    await flush()
    expect(received).toHaveLength(1)
  })

  test('handles agent requests with string and numeric ids, errors, and missing handler (-32601)', async () => {
    const { output, conn, sent } = createPair()

    // No handler registered yet -> -32601 with string id echoed unchanged
    output.write(JSON.stringify({ jsonrpc: '2.0', id: '1', method: 'unknown/method', params: {} }) + '\n')
    await flush()
    expect(sent[0]).toEqual({
      jsonrpc: '2.0',
      id: '1',
      error: { code: -32601, message: 'Method not found: unknown/method' }
    })

    // Register handler
    conn.onRequest(async (method, params) => {
      if (method === 'session/request_permission') {
        return { outcome: { outcome: 'selected', optionId: 'deny' }, echo: params }
      }
      if (method === 'boom/acp') {
        throw new AcpError(-32601, 'Not supported')
      }
      throw new Error('Unexpected failure')
    })

    output.write(JSON.stringify({ jsonrpc: '2.0', id: 'req-2', method: 'session/request_permission', params: { x: 1 } }) + '\n')
    output.write(JSON.stringify({ jsonrpc: '2.0', id: 42, method: 'boom/acp' }) + '\n')
    output.write(JSON.stringify({ jsonrpc: '2.0', id: 43, method: 'boom/generic' }) + '\n')
    await flush()

    expect(sent.slice(1)).toEqual([
      {
        jsonrpc: '2.0',
        id: 'req-2',
        result: { outcome: { outcome: 'selected', optionId: 'deny' }, echo: { x: 1 } }
      },
      {
        jsonrpc: '2.0',
        id: 42,
        error: { code: -32601, message: 'Not supported' }
      },
      {
        jsonrpc: '2.0',
        id: 43,
        error: { code: -32603, message: 'Unexpected failure' }
      }
    ])
  })

  test('ignores blank lines, non-JSON lines, and non-object JSON values', async () => {
    const { output, conn } = createPair()
    const received: string[] = []
    conn.onNotification((method) => received.push(method))

    const p = conn.request('ping')
    await flush()

    output.write('\n   \r\nnot json at all\n123\n"string"\n[1,2,3]\nnull\n')
    output.write(JSON.stringify({ jsonrpc: '2.0', method: 'after/noise' }) + '\n')
    output.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: 'pong' }) + '\n')

    expect(await p).toBe('pong')
    expect(received).toEqual(['after/noise'])
  })

  test('closes connection with error when a line exceeds 2 MB', async () => {
    const { output, conn } = createPair()
    const onClose = vi.fn()
    conn.onClose(onClose)

    const p = conn.request('slow')
    await flush()

    const huge = 'x'.repeat(2 * 1024 * 1024 + 1)
    output.write(huge)

    await expect(p).rejects.toBeInstanceOf(ConnectionClosedError)
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onClose.mock.calls[0][0]).toBeInstanceOf(Error)
    expect((onClose.mock.calls[0][0] as Error).message).toMatch(/2 MB/)
  })

  test('closes connection with error when an over-long newline-terminated line arrives in one chunk', async () => {
    const { output, conn } = createPair()
    const onClose = vi.fn()
    conn.onClose(onClose)

    const p = conn.request('slow')
    await flush()

    output.write(`{"jsonrpc":"2.0","id":1,"result":"${'a'.repeat(2 * 1024 * 1024)}"}\n`)

    await expect(p).rejects.toBeInstanceOf(ConnectionClosedError)
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onClose.mock.calls[0][0]).toBeInstanceOf(Error)
  })

  test('rejects all pending requests and fires onClose once on stream end', async () => {
    const { output, conn } = createPair()
    const onClose = vi.fn()
    conn.onClose(onClose)

    const p1 = conn.request('a')
    const p2 = conn.request('b')
    await flush()

    output.end()

    await expect(p1).rejects.toBeInstanceOf(ConnectionClosedError)
    await expect(p2).rejects.toBeInstanceOf(ConnectionClosedError)
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledWith(undefined)

    // Subsequent requests immediately reject
    await expect(conn.request('c')).rejects.toBeInstanceOf(ConnectionClosedError)
  })

  test('rejects pending requests and passes error to onClose on stream error', async () => {
    const { output, conn } = createPair()
    const onClose = vi.fn()
    conn.onClose(onClose)

    const p = conn.request('a')
    await flush()

    const boom = new Error('pipe broken')
    output.destroy(boom)

    await expect(p).rejects.toBeInstanceOf(ConnectionClosedError)
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledWith(boom)
  })
})
