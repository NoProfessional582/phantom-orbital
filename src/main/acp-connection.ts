import type { Readable, Writable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'

const MAX_LINE_BYTES = 2 * 1024 * 1024
const METHOD_NOT_FOUND = -32601
const INTERNAL_ERROR = -32603

export type JsonRpcId = string | number
export type NotificationHandler = (method: string, params: unknown) => void
export type RequestHandler = (method: string, params: unknown) => Promise<unknown> | unknown
export type CloseHandler = (error?: Error) => void

export class AcpError extends Error {
  readonly code: number
  readonly data?: unknown

  constructor(code: number, message: string, data?: unknown) {
    super(message)
    this.name = 'AcpError'
    this.code = code
    this.data = data
  }
}

export class ConnectionClosedError extends Error {
  constructor(message = 'ACP connection closed', options?: ErrorOptions) {
    super(message, options)
    this.name = 'ConnectionClosedError'
  }
}

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (reason: unknown) => void
}

export interface AcpConnectionOptions {
  input: Writable
  output: Readable
}

export class AcpConnection {
  private readonly input: Writable
  private readonly output: Readable
  private readonly decoder = new StringDecoder('utf8')
  private readonly pending = new Map<number, PendingRequest>()
  private readonly notificationHandlers = new Set<NotificationHandler>()
  private readonly closeHandlers = new Set<CloseHandler>()
  private requestHandler: RequestHandler | null = null
  private nextId = 1
  private buffer = ''
  private closed = false

  private readonly handleData = (chunk: Buffer | string): void => {
    if (this.closed) return
    this.buffer += typeof chunk === 'string' ? chunk : this.decoder.write(chunk)
    this.drainBuffer()
  }

  private readonly handleEnd = (): void => {
    if (this.closed) return
    this.buffer += this.decoder.end()
    this.drainBuffer()
    if (!this.closed && this.buffer.length > 0) {
      const trailing = this.buffer
      this.buffer = ''
      if (Buffer.byteLength(trailing, 'utf8') > MAX_LINE_BYTES) {
        this.close(new Error('ACP line exceeds 2 MB limit'))
        return
      }
      this.handleLine(trailing)
    }
    this.close()
  }

  private readonly handleError = (error: Error): void => {
    this.close(error)
  }

  private readonly handleStreamClose = (): void => {
    this.close()
  }

  constructor({ input, output }: AcpConnectionOptions) {
    this.input = input
    this.output = output
    this.output.on('data', this.handleData)
    this.output.on('end', this.handleEnd)
    this.output.on('error', this.handleError)
    this.output.on('close', this.handleStreamClose)
    this.input.on('error', this.handleError)
  }

  request(method: string, params?: unknown): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new ConnectionClosedError())
    }
    const id = this.nextId++
    const message: Record<string, unknown> = { jsonrpc: '2.0', id, method }
    if (params !== undefined) message.params = params

    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.send(message)
    })
  }

  notify(method: string, params?: unknown): void {
    if (this.closed) return
    const message: Record<string, unknown> = { jsonrpc: '2.0', method }
    if (params !== undefined) message.params = params
    this.send(message)
  }

  onNotification(handler: NotificationHandler): () => void {
    this.notificationHandlers.add(handler)
    return () => {
      this.notificationHandlers.delete(handler)
    }
  }

  onRequest(handler: RequestHandler): void {
    this.requestHandler = handler
  }

  onClose(handler: CloseHandler): () => void {
    this.closeHandlers.add(handler)
    return () => {
      this.closeHandlers.delete(handler)
    }
  }

  close(error?: Error): void {
    if (this.closed) return
    this.closed = true

    this.output.off('data', this.handleData)
    this.output.off('end', this.handleEnd)
    this.output.off('error', this.handleError)
    this.output.off('close', this.handleStreamClose)
    this.input.off('error', this.handleError)

    const closedError = error
      ? new ConnectionClosedError(`ACP connection closed: ${error.message}`, { cause: error })
      : new ConnectionClosedError()

    for (const pending of this.pending.values()) {
      pending.reject(closedError)
    }
    this.pending.clear()

    for (const handler of this.closeHandlers) {
      handler(error)
    }
  }

  private send(payload: Record<string, unknown>): void {
    if (this.closed) return
    try {
      this.input.write(`${JSON.stringify(payload)}\n`)
    } catch (err) {
      this.close(err instanceof Error ? err : new Error(String(err)))
    }
  }

  private drainBuffer(): void {
    while (!this.closed) {
      const newline = this.buffer.indexOf('\n')
      if (newline === -1) break
      const line = this.buffer.slice(0, newline)
      this.buffer = this.buffer.slice(newline + 1)
      if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) {
        this.close(new Error('ACP line exceeds 2 MB limit'))
        return
      }
      this.handleLine(line)
    }
    if (!this.closed && Buffer.byteLength(this.buffer, 'utf8') > MAX_LINE_BYTES) {
      this.close(new Error('ACP line exceeds 2 MB limit'))
    }
  }

  private handleLine(raw: string): void {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    if (!line.trim()) return

    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      return
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return

    const msg = parsed as Record<string, unknown>
    const hasMethod = typeof msg.method === 'string'
    const hasId = typeof msg.id === 'string' || typeof msg.id === 'number'

    if (!hasMethod && hasId) {
      this.handleResponse(msg.id as JsonRpcId, msg)
      return
    }
    if (hasMethod && hasId) {
      this.handleIncomingRequest(msg.id as JsonRpcId, msg.method as string, msg.params)
      return
    }
    if (hasMethod && !hasId) {
      for (const handler of this.notificationHandlers) {
        handler(msg.method as string, msg.params)
      }
    }
  }

  private handleResponse(id: JsonRpcId, msg: Record<string, unknown>): void {
    if (typeof id !== 'number') return
    const pending = this.pending.get(id)
    if (!pending) return
    this.pending.delete(id)

    if (msg.error && typeof msg.error === 'object') {
      const err = msg.error as Record<string, unknown>
      const code = typeof err.code === 'number' ? err.code : INTERNAL_ERROR
      const message = typeof err.message === 'string' ? err.message : 'ACP error'
      pending.reject(new AcpError(code, message, err.data))
      return
    }
    pending.resolve(msg.result)
  }

  private handleIncomingRequest(id: JsonRpcId, method: string, params: unknown): void {
    const handler = this.requestHandler
    if (!handler) {
      this.send({
        jsonrpc: '2.0',
        id,
        error: { code: METHOD_NOT_FOUND, message: `Method not found: ${method}` }
      })
      return
    }

    Promise.resolve()
      .then(() => handler(method, params))
      .then(
        (result) => {
          this.send({ jsonrpc: '2.0', id, result: result === undefined ? null : result })
        },
        (err: unknown) => {
          if (err instanceof AcpError) {
            this.send({ jsonrpc: '2.0', id, error: { code: err.code, message: err.message } })
            return
          }
          const message = err instanceof Error ? err.message : String(err)
          this.send({ jsonrpc: '2.0', id, error: { code: INTERNAL_ERROR, message } })
        }
      )
  }
}
