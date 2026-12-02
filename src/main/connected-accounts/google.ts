import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { simpleParser } from 'mailparser'
import type { ConnectedCalendar, ConnectedEvent, ConnectedMail, MailSummary } from '../../shared/connected-accounts'
import { AccountError, record, required, type Account, type EventDraft, type GoogleClient } from './model'

const CALENDAR = 'https://www.googleapis.com/calendar/v3'
const MAIL = 'https://gmail.googleapis.com/gmail/v1/users/me'
const TOKEN = 'https://oauth2.googleapis.com/token'
const scope = {
  list: 'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
  events: 'https://www.googleapis.com/auth/calendar.events.readonly',
  create: 'https://www.googleapis.com/auth/calendar.events.owned',
  mail: 'https://www.googleapis.com/auth/gmail.readonly',
}

type GoogleAccount = Extract<Account, { provider: 'google' }>
type Json = Record<string, unknown>
const object = (value: unknown): Json => value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {}
const string = (value: unknown) => typeof value === 'string' ? value : ''
const list = (value: unknown) => Array.isArray(value) ? value.map(object) : []

class GoogleResponseError extends AccountError {
  constructor(readonly status: number) {
    super(status === 401 ? 'Reconnect your Google account and try again.' : `Google returned an error (${status}).`)
  }
}

async function json(response: Response, size = 2_000_000): Promise<Json> {
  if (!response.ok) { await response.body?.cancel(); throw new GoogleResponseError(response.status) }
  const reader = response.body?.getReader()
  if (!reader) throw new AccountError('Google returned an empty response.')
  const chunks: Uint8Array[] = []
  let received = 0
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) break
      received += part.value.byteLength
      if (received > size) throw new AccountError('Google returned more data than Orbital can display.')
      chunks.push(part.value)
    }
    return object(JSON.parse(Buffer.concat(chunks).toString('utf8')))
  } finally { await reader.cancel().catch(() => {}) }
}

export function parseGoogleClient(value: unknown): GoogleClient {
  const message = 'Choose the JSON credentials for a Google OAuth Desktop app.'
  if (typeof value !== 'string' || value.length > 32_768) throw new AccountError(message)
  try {
    const installed = record(record(JSON.parse(value.replace(/^\uFEFF/, ''))).installed)
    const id = required(installed.client_id, 256, message)
    const secret = required(installed.client_secret, 256, message)
    if (!/^[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/.test(id)) throw new Error()
    return { id, secret }
  } catch { throw new AccountError(message) }
}

async function authorizationCode(client: GoogleClient, scopes: string[], openBrowser: (url: string) => Promise<void>, signal: AbortSignal) {
  signal.throwIfAborted()
  const state = randomBytes(32).toString('base64url')
  const verifier = randomBytes(32).toString('base64url')
  const controller = AbortSignal.any([signal, AbortSignal.timeout(180_000)])
  const server = createServer()
  server.requestTimeout = 10_000
  server.headersTimeout = 10_000
  const close = () => { server.close(); server.closeAllConnections() }
  let onAbort = () => {}
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening', { signal: controller })
    const address = server.address()
    if (!address || typeof address === 'string') throw new AccountError('Could not open the Google sign-in callback.')
    const redirect = `http://127.0.0.1:${address.port}/oauth/callback`
    const authorize = new URL('https://accounts.google.com/o/oauth2/v2/auth')
    authorize.search = new URLSearchParams({ client_id: client.id, redirect_uri: redirect, response_type: 'code',
      scope: scopes.join(' '), access_type: 'offline', prompt: 'consent select_account', state,
      code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    }).toString()
    const result = new Promise<string>((resolve, reject) => {
      onAbort = () => reject(new AccountError('Google sign-in was cancelled or timed out.'))
      controller.addEventListener('abort', onAbort, { once: true })
      server.on('request', (request, response) => {
        const query = new URL(`http://127.0.0.1${request.url?.startsWith('/') ? request.url : '/'}`)
        response.setHeader('Content-Type', 'text/plain; charset=utf-8')
        response.setHeader('Cache-Control', 'no-store')
        response.setHeader('Connection', 'close')
        if (request.method !== 'GET' || request.headers.host !== `127.0.0.1:${address.port}` || query.pathname !== '/oauth/callback' || query.searchParams.get('state') !== state) {
          response.writeHead(400).end('Invalid sign-in request.')
          return
        }
        const code = query.searchParams.get('code')
        const allowed = !!code && !query.searchParams.has('error')
        response.once('finish', () => allowed ? resolve(code) : reject(new AccountError('Google sign-in was declined.')))
        response.end(allowed ? 'Sign-in received. Return to Phantom Orbital to finish.' : 'Sign-in cancelled. Return to Phantom Orbital.')
      })
    })
    // The callback may time out while the operating system is opening the browser.
    void result.catch(() => {})
    await openBrowser(authorize.href)
    return { code: await result, redirect, verifier }
  } finally { controller.removeEventListener('abort', onAbort); close() }
}

async function token(client: GoogleClient, params: Record<string, string>, signal: AbortSignal) {
  const response = await fetch(TOKEN, {
    method: 'POST', redirect: 'error', body: new URLSearchParams({ client_id: client.id, client_secret: client.secret, ...params }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
  })
  if (response.status === 400) { await response.body?.cancel(); throw new AccountError('Google authorization expired or was rejected. Reconnect and check the Desktop client and OAuth consent settings.') }
  return json(response)
}

export async function connectGoogle(input: unknown, openBrowser: (url: string) => Promise<void>, signal: AbortSignal): Promise<GoogleAccount> {
  const data = record(input)
  const client = parseGoogleClient(data.clientConfig)
  const scopes = ['openid', 'email']
  if (data.calendar === true) scopes.push(scope.list, scope.events)
  if (data.mail === true) scopes.push(scope.mail)
  if (data.calendar === true && data.createEvents === true) scopes.push(scope.create)
  if (scopes.length === 2) throw new AccountError('Select email or calendar access.')
  const { code, redirect, verifier } = await authorizationCode(client, scopes, openBrowser, signal)
  const grant = await token(client, { grant_type: 'authorization_code', code, redirect_uri: redirect, code_verifier: verifier }, signal)
  const granted = string(grant.scope).split(' ')
  const refreshToken = string(grant.refresh_token)
  const accessToken = string(grant.access_token)
  if (!accessToken || !refreshToken) throw new AccountError('Google did not grant offline access. Reconnect and grant access in the browser.')
  const calendar = data.calendar === true && granted.includes(scope.list) && granted.includes(scope.events)
  const mail = data.mail === true && granted.includes(scope.mail)
  if (!calendar && !mail) throw new AccountError('Grant either Gmail or Calendar access to finish connecting.')
  const profile = await request('https://openidconnect.googleapis.com/v1/userinfo', accessToken, signal)
  const email = required(profile.email, 254, 'Google did not provide the account email address.')
  return { provider: 'google', client, refreshToken, email, calendar, mail,
    createEvents: calendar && data.createEvents === true && granted.includes(scope.create) }
}

async function request(url: string, accessToken: string, signal: AbortSignal, body?: Json) {
  const headers: Record<string, string> = { Authorization: `Bearer ${accessToken}` }
  if (body) headers['Content-Type'] = 'application/json'
  return json(await fetch(url, { headers, redirect: 'error', method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]) }))
}

export async function googleAccess(account: GoogleAccount, signal: AbortSignal) {
  const grant = await token(account.client, { grant_type: 'refresh_token', refresh_token: account.refreshToken }, signal)
  return required(grant.access_token, 8192, 'Google did not return an access token. Reconnect your account.')
}

export async function revokeGoogle(account: GoogleAccount, signal: AbortSignal) {
  const response = await fetch('https://oauth2.googleapis.com/revoke', { method: 'POST', redirect: 'error',
    body: new URLSearchParams({ token: account.refreshToken }), signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]) })
  await response.body?.cancel()
  return response.ok
}

export async function googleCalendars(access: string, signal: AbortSignal): Promise<ConnectedCalendar[]> {
  const calendars: ConnectedCalendar[] = []
  let cursor = ''
  do {
    const query = new URLSearchParams({ maxResults: '100', fields: 'items(id,summary,summaryOverride,accessRole),nextPageToken' })
    if (cursor) query.set('pageToken', cursor)
    const result = await request(`${CALENDAR}/users/me/calendarList?${query}`, access, signal)
    for (const entry of list(result.items)) {
      if (string(entry.id)) calendars.push({ id: string(entry.id), name: string(entry.summaryOverride || entry.summary).slice(0, 160) || 'Calendar', writable: entry.accessRole === 'owner' })
    }
    cursor = string(result.nextPageToken)
  } while (cursor && calendars.length < 300)
  return calendars
}

function eventsUrl(calendar: string) { return `${CALENDAR}/calendars/${encodeURIComponent(calendar)}/events` }

export async function googleEvents(access: string, calendar: string, start: string, end: string, signal: AbortSignal): Promise<ConnectedEvent[]> {
  const query = new URLSearchParams({ singleEvents: 'true', orderBy: 'startTime', timeMin: start, timeMax: end, maxResults: '50', fields: 'items(summary,start,status)' })
  const result = await request(`${eventsUrl(calendar)}?${query}`, access, signal)
  return list(result.items).filter(item => item.status !== 'cancelled').flatMap(item => {
    const start = object(item.start)
    const value = string(start.dateTime || start.date)
    return value ? [{ title: string(item.summary).slice(0, 240) || 'Untitled event', start: value, allDay: !!start.date }] : []
  })
}

export async function createGoogleEvent(access: string, draft: EventDraft, id: string, signal: AbortSignal) {
  const url = eventsUrl(draft.calendarId)
  try {
    await request(url, access, signal, { id, summary: draft.title,
      start: { dateTime: draft.start, timeZone: draft.timeZone }, end: { dateTime: draft.end, timeZone: draft.timeZone } })
  } catch (error) {
    if (signal.aborted || (error instanceof GoogleResponseError && error.status < 500 && error.status !== 409 && error.status !== 408)) throw error
    const existing = await request(`${url}/${id}`, access, signal).catch(() => undefined)
    if (existing?.id !== id) throw new AccountError('Google did not confirm the event. Retry the same details to check again.')
  }
}

function headers(payload: Json) {
  const fields = new Map(list(payload.headers).map(header => [string(header.name).toLowerCase(), string(header.value)]))
  return { subject: fields.get('subject')?.slice(0, 240) || '(No subject)', sender: fields.get('from')?.slice(0, 240) || 'Unknown sender' }
}

function mailSummary(message: Json): MailSummary {
  const date = new Date(Number(message.internalDate))
  return { id: string(message.id), ...headers(object(message.payload)), date: Number.isFinite(date.getTime()) ? date.toISOString() : '' }
}

export async function googleSearch(access: string, subject: string, signal: AbortSignal): Promise<MailSummary[]> {
  const query = new URLSearchParams({ maxResults: '15', labelIds: 'INBOX' })
  if (subject) query.set('q', `subject:"${subject.replace(/["\\]/g, ' ').trim()}"`)
  const result = await request(`${MAIL}/messages?${query}`, access, signal)
  const messages = list(result.messages).map(message => string(message.id)).filter(Boolean)
  return Promise.all(messages.map(async id => mailSummary(await request(
    `${MAIL}/messages/${encodeURIComponent(id)}?format=metadata&metadataHeaders=From&metadataHeaders=Subject`, access, signal))))
}

function messagePart(part: Json, type: string): string {
  if (part.filename) return ''
  if (part.mimeType === type) {
    const data = string(object(part.body).data)
    if (data) return Buffer.from(data.slice(0, 240_000), 'base64url').toString('utf8')
  }
  for (const entry of list(part.parts)) {
    const match = messagePart(entry, type)
    if (match) return match
  }
  return ''
}

export async function googleMail(access: string, id: string, signal: AbortSignal): Promise<ConnectedMail> {
  const message = await request(`${MAIL}/messages/${encodeURIComponent(id)}?format=full`, access, signal)
  const payload = object(message.payload)
  let body = messagePart(payload, 'text/plain')
  if (!body) {
    const html = messagePart(payload, 'text/html')
    if (html) {
      const parsed = await simpleParser(`Content-Type: text/html; charset=utf-8\r\n\r\n${html}`, { skipTextToHtml: true })
      body = parsed.text ?? ''
    }
  }
  return { ...mailSummary(message), body: body.slice(0, 20_000) || '(No text body available.)' }
}
