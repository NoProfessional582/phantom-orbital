import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import { afterEach, expect, test, vi } from 'vitest'
import { connectGoogle, createGoogleEvent, parseGoogleClient } from './google'
import { appleCalendars, appleCalendarUrl, appleEventData, appleEvents, createAppleEvent } from './icloud'
import { parseDraft, type Account } from './model'

afterEach(() => vi.unstubAllGlobals())

vi.mock('node:http', async importOriginal => {
  const original = await importOriginal<typeof import('node:http')>()
  const { EventEmitter } = await import('node:events')
  return { ...original, createServer: vi.fn(() => {
    const server = new EventEmitter()
    return Object.assign(server, { listen: () => queueMicrotask(() => server.emit('listening')), address: () => ({ port: 9123 }), close() {}, closeAllConnections() {} })
  }) }
})

const id = 'abcd1234abcd1234abcd1234abcd1234'
const draft = { calendarId: 'calendar', title: 'Board meeting, notes; check-in', start: '2026-12-07T18:00:00.000Z', end: '2026-12-07T19:00:00.000Z', timeZone: 'UTC' }
const signal = new AbortController().signal

test('desktop sign-in checks state, uses PKCE, and records the scopes Google granted', async () => {
  const clientConfig = JSON.stringify({ installed: {
    client_id: 'orbital-test.apps.googleusercontent.com', client_secret: 'synthetic-client-secret', auth_uri: 'https://untrusted.invalid',
  } })
  let challenge = ''
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    if (url === 'https://oauth2.googleapis.com/token') {
      const token = init.body as URLSearchParams
      expect(token.get('client_id')).toBe('orbital-test.apps.googleusercontent.com')
      expect(token.get('code')).toBe('approved-test-code')
      expect(createHash('sha256').update(token.get('code_verifier')!).digest('base64url')).toBe(challenge)
      return Response.json({ access_token: 'test-access', refresh_token: 'test-refresh', scope: [
        'openid', 'https://www.googleapis.com/auth/calendar.calendarlist.readonly', 'https://www.googleapis.com/auth/calendar.events.readonly',
      ].join(' ') })
    }
    expect(url).toBe('https://openidconnect.googleapis.com/v1/userinfo')
    return Response.json({ email: 'calendar@example.test' })
  }))

  const account = await connectGoogle({ clientConfig, mail: true, calendar: true, createEvents: true }, async url => {
    const authorize = new URL(url)
    expect(authorize.origin).toBe('https://accounts.google.com')
    expect(authorize.searchParams.get('code_challenge_method')).toBe('S256')
    challenge = authorize.searchParams.get('code_challenge')!
    const callback = new URL(authorize.searchParams.get('redirect_uri')!)
    expect(callback.hostname).toBe('127.0.0.1')
    const server = vi.mocked(createServer).mock.results.at(-1)?.value
    const send = (url: URL) => {
      const writeHead = vi.fn()
      const response = Object.assign(new EventEmitter(), {
        setHeader: vi.fn(), writeHead: () => { writeHead(); return response }, end: () => response.emit('finish'),
      })
      server!.emit('request', { method: 'GET', headers: { host: url.host }, url: `${url.pathname}${url.search}` }, response)
      return writeHead
    }
    callback.search = 'state=forged&code=wrong-code'
    expect(send(callback)).toHaveBeenCalledOnce()
    callback.search = new URLSearchParams({ state: authorize.searchParams.get('state')!, code: 'approved-test-code' }).toString()
    expect(send(callback)).not.toHaveBeenCalled()
  }, signal)

  expect(account).toMatchObject({ provider: 'google', email: 'calendar@example.test', mail: false, createEvents: false })
  expect(() => parseGoogleClient('{"web":{}}')).toThrow('Desktop app')
})

test('Google reconciles a duplicate insert against the original stable event ID', async () => {
  const request = vi.fn()
    .mockResolvedValueOnce(new Response('', { status: 409 }))
    .mockResolvedValueOnce(Response.json({ id }))
  vi.stubGlobal('fetch', request)
  await createGoogleEvent('synthetic', draft, id, signal)
  expect(JSON.parse(request.mock.calls[0][1].body)).toMatchObject({ id, summary: draft.title })
  expect(request.mock.calls[1][0]).toMatch(new RegExp(`/events/${id}$`))
})

test('CalDAV discovers an iCloud calendar, checks its privileges and conditionally creates an event', async () => {
  const account: Extract<Account, { provider: 'icloud' }> = { provider: 'icloud', email: 'calendar@example.test', password: 'synthetic', createEvents: true, mail: false, calendar: true }
  const multistatus = (path: string, props: string) => new Response(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>${path}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`, { status: 207, headers: { 'Content-Type': 'application/xml' } })
  const fetcher = vi.fn(async (url: URL, init: RequestInit) => {
    if (init.method === 'PUT') return new Response(null, { status: 201 })
    if (init.method === 'REPORT') return multistatus('/home/calendar/calendar.ics',
      `<d:getetag>test</d:getetag><c:calendar-data><![CDATA[${appleEventData(draft, id)}]]></c:calendar-data>`)
    switch (url.pathname) {
      case '/.well-known/caldav': return new Response(null, { status: 301, headers: { Location: 'https://p01-caldav.icloud.com/' } })
      case '/': return multistatus('/', '<d:current-user-principal><d:href>/principal/</d:href></d:current-user-principal>')
      case '/principal/': return multistatus('/principal/', '<c:calendar-home-set><d:href>/home/</d:href></c:calendar-home-set>')
      case '/home/': return multistatus('/home/calendar/', '<d:displayname>Work</d:displayname><d:resourcetype><d:collection/><c:calendar/></d:resourcetype><c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set><d:current-user-privilege-set><d:privilege><d:bind/></d:privilege></d:current-user-privilege-set>')
      default: return multistatus('/home/calendar/', '<d:supported-report-set/>')
    }
  })
  vi.stubGlobal('fetch', fetcher)

  const calendars = await appleCalendars(account, signal)
  expect(calendars).toEqual([{ id: expect.any(String), name: 'Work', writable: true }])
  const [calendar] = calendars
  const events = await appleEvents(account, calendar.id, '2026-12-01T00:00:00Z', '2027-01-01T00:00:00Z', signal)
  expect(events).toEqual([{ title: draft.title, start: draft.start, allDay: false }])
  await createAppleEvent(account, { ...draft, calendarId: calendar.id }, id, signal)
  const [url, put] = fetcher.mock.calls.find(([, request]) => request.method === 'PUT')!
  expect(url.href).toBe(`https://p01-caldav.icloud.com/home/calendar/${id}.ics`)
  expect(new Headers(put.headers).get('if-none-match')).toBe('*')
  expect(put.body).toContain(`UID:${id}@phantom-orbital`)
  expect(() => appleCalendarUrl('https://caldav.icloud.com.untrusted.test/')).toThrow('unexpected calendar address')
})

test('an event draft rejects invalid calendar dates and nonpositive durations', () => {
  expect(() => parseDraft({ ...draft, start: '2026-02-30T12:00', end: '2026-03-01T13:00' })).toThrow('does not exist')
  expect(() => parseDraft({ ...draft, start: '2026-12-07T14:00', end: '2026-12-07T13:00' })).toThrow('end after')
})
