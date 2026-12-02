import { createHash } from 'node:crypto'
import ICAL from 'ical.js'
import { ImapFlow, type FetchMessageObject } from 'imapflow'
import { simpleParser } from 'mailparser'
import { createDAVClient, type DAVCalendar } from 'tsdav'
import type { ConnectedCalendar, ConnectedEvent, ConnectedMail, MailSummary } from '../../shared/connected-accounts'
import { AccountError, record, required, type Account, type EventDraft } from './model'

type AppleAccount = Extract<Account, { provider: 'icloud' }>
type AppleCalendar = ConnectedCalendar & { collection: DAVCalendar }
const serverUrl = 'https://caldav.icloud.com/'

export function appleCalendarUrl(value: string): URL {
  const url = new URL(value)
  if (url.protocol !== 'https:' || !/^(?:p\d+-)?caldav\.icloud\.com$/i.test(url.hostname) || url.port || url.username || url.password) {
    throw new AccountError('iCloud returned an unexpected calendar address.')
  }
  return url
}

function calendarTransport(signal: AbortSignal): typeof fetch {
  return async (input, init) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    let url = appleCalendarUrl(raw)
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(20_000)])
    for (let hop = 0; hop < 4; hop++) {
      const response = await fetch(url, { ...init, signal: timeout, redirect: 'manual' })
      const redirect = response.headers.get('Location')
      if (init?.redirect === 'manual' || ![301, 302, 307, 308].includes(response.status) || !redirect) return response
      await response.body?.cancel()
      url = appleCalendarUrl(new URL(redirect, url).href)
    }
    throw new AccountError('iCloud redirected the calendar request too many times.')
  }
}

async function dav(account: AppleAccount, signal: AbortSignal) {
  return createDAVClient({ serverUrl, credentials: { username: account.email, password: account.password },
    authMethod: 'Basic', defaultAccountType: 'caldav', fetch: calendarTransport(signal) })
}

function canAddEvents(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false
  return Object.entries(value).some(([key, child]) => /^(?:[a-z-]+:)?(?:all|write|bind)$/i.test(key) || canAddEvents(child))
}

function calendarId(url: string) { return createHash('sha256').update(url).digest('base64url') }

async function calendars(client: Awaited<ReturnType<typeof dav>>): Promise<AppleCalendar[]> {
  const collections = await client.fetchCalendars({ props: { 'd:displayname': {}, 'd:current-user-privilege-set': {} }, projectedProps: { currentUserPrivilegeSet: true } })
  return collections.filter(item => !item.components?.length || item.components.includes('VEVENT')).map(collection => {
    const url = appleCalendarUrl(collection.url).href
    return { id: calendarId(url), name: typeof collection.displayName === 'string' ? collection.displayName.slice(0, 160) : 'Calendar',
      writable: canAddEvents(collection.projectedProps?.currentUserPrivilegeSet), collection }
  })
}

export async function appleCalendars(account: AppleAccount, signal: AbortSignal): Promise<ConnectedCalendar[]> {
  return (await calendars(await dav(account, signal))).map(({ id, name, writable }) => ({ id, name, writable }))
}

async function mailbox<T>(account: AppleAccount, signal: AbortSignal, visit: (client: ImapFlow) => Promise<T>): Promise<T> {
  signal.throwIfAborted()
  const client = new ImapFlow({ host: 'imap.mail.me.com', port: 993, secure: true, logger: false, disableAutoIdle: true,
    auth: { user: account.mailAddress || account.email, pass: account.password }, connectionTimeout: 15_000, greetingTimeout: 10_000, socketTimeout: 20_000 })
  const close = () => client.close()
  client.on('error', close)
  signal.addEventListener('abort', close, { once: true })
  try {
    await client.connect()
    await client.mailboxOpen('INBOX', { readOnly: true })
    return await visit(client)
  } finally { signal.removeEventListener('abort', close); close() }
}

export async function connectICloud(input: unknown, signal: AbortSignal): Promise<AppleAccount> {
  const data = record(input)
  const email = required(data.email, 254, 'Enter your Apple Account email address.').toLowerCase()
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new AccountError('Enter your Apple Account email address.')
  const password = required(data.password, 80, 'Enter an Apple app-specific password.')
  const mailAddress = data.mail === true && data.mailAddress ? required(data.mailAddress, 254, 'Enter your iCloud Mail address.') : undefined
  if (mailAddress && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mailAddress)) throw new AccountError('Enter your iCloud Mail address.')
  const account: AppleAccount = { provider: 'icloud', email, mailAddress, password, calendar: data.calendar === true,
    mail: data.mail === true, createEvents: data.calendar === true && data.createEvents === true }
  if (!account.calendar && !account.mail) throw new AccountError('Select email or calendar access.')
  if (account.calendar) {
    try { await appleCalendars(account, signal) }
    catch { signal.throwIfAborted(); throw new AccountError('Could not connect to iCloud Calendar. Check the Apple Account and app-specific password.') }
  }
  if (account.mail) {
    try { await mailbox(account, signal, async () => {}) }
    catch { signal.throwIfAborted(); throw new AccountError('Could not open iCloud Mail. Verify iCloud Mail is enabled and use your iCloud Mail address, or connect with Calendar only.') }
  }
  return account
}

function fromCalendar(data: string): ConnectedEvent[] {
  const calendar = new ICAL.Component(ICAL.parse(data))
  return calendar.getAllSubcomponents('vevent').flatMap(component => {
    const event = new ICAL.Event(component)
    const start = event.startDate
    if (!start || component.getFirstPropertyValue('status') === 'CANCELLED') return []
    return [{ title: event.summary?.slice(0, 240) || 'Untitled event', start: start.isDate ? start.toString() : start.toJSDate().toISOString(), allDay: start.isDate }]
  })
}

export async function appleEvents(account: AppleAccount, id: string, start: string, end: string, signal: AbortSignal): Promise<ConnectedEvent[]> {
  const client = await dav(account, signal)
  const target = (await calendars(client)).find(calendar => calendar.id === id)
  if (!target) throw new AccountError('That iCloud calendar is no longer available.')
  const objects = await client.fetchCalendarObjects({ calendar: target.collection, expand: true, timeRange: { start, end }, useMultiGet: false })
  return objects.flatMap(item => typeof item.data === 'string' ? fromCalendar(item.data) : [])
    .sort((a, b) => a.start.localeCompare(b.start)).slice(0, 50)
}

export function appleEventData(draft: EventDraft, id: string): string {
  const calendar = new ICAL.Component('vcalendar')
  calendar.updatePropertyWithValue('version', '2.0')
  calendar.updatePropertyWithValue('prodid', '-//Phantom Orbital//Connected Accounts//EN')
  const component = new ICAL.Component('vevent')
  calendar.addSubcomponent(component)
  const event = new ICAL.Event(component)
  event.uid = `${id}@phantom-orbital`
  event.summary = draft.title
  event.startDate = ICAL.Time.fromJSDate(new Date(draft.start), true)
  event.endDate = ICAL.Time.fromJSDate(new Date(draft.end), true)
  component.updatePropertyWithValue('dtstamp', ICAL.Time.fromJSDate(new Date(), true))
  return `${calendar.toString()}\r\n`
}

export async function createAppleEvent(account: AppleAccount, draft: EventDraft, id: string, signal: AbortSignal) {
  const client = await dav(account, signal)
  const target = (await calendars(client)).find(calendar => calendar.id === draft.calendarId)
  if (!target?.writable) throw new AccountError('That iCloud calendar does not allow event creation.')
  const url = new URL(`${id}.ics`, `${target.collection.url.replace(/\/$/, '')}/`)
  const request = calendarTransport(signal)
  const authorization = `Basic ${Buffer.from(`${account.email}:${account.password}`).toString('base64')}`
  let status = 0
  try {
    const response = await request(url, { method: 'PUT', headers: { Authorization: authorization, 'Content-Type': 'text/calendar; charset=utf-8', 'If-None-Match': '*' }, body: appleEventData(draft, id) })
    status = response.status
    await response.body?.cancel()
    if (response.ok) return
  } catch { signal.throwIfAborted() }
  if (status && status < 500 && status !== 412 && status !== 408) throw new AccountError(`iCloud could not create the event (${status}).`)
  try {
    const existing = await request(url, { headers: { Authorization: authorization } })
    const body = existing.ok ? await existing.text() : ''
    if (!existing.ok) await existing.body?.cancel()
    if (body && new ICAL.Component(ICAL.parse(body)).getFirstSubcomponent('vevent')?.getFirstPropertyValue('uid') === `${id}@phantom-orbital`) return
  } catch { signal.throwIfAborted() }
  throw new AccountError('iCloud did not confirm the event. Retry the same details to check again.')
}

function summarize(message: FetchMessageObject, validity: bigint): MailSummary {
  const from = message.envelope?.from?.[0]
  const rawDate = message.envelope?.date
  const date = rawDate instanceof Date ? rawDate : new Date(rawDate ?? '')
  return { id: `${validity}:${message.uid}`, sender: [from?.name, from?.address].filter(Boolean).join(' · ').slice(0, 240) || 'Unknown sender',
    subject: message.envelope?.subject?.slice(0, 240) || '(No subject)', date: Number.isFinite(date.getTime()) ? date.toISOString() : '' }
}

export async function appleSearch(account: AppleAccount, subject: string, signal: AbortSignal): Promise<MailSummary[]> {
  return mailbox(account, signal, async client => {
    const box = client.mailbox
    if (!box || !box.exists) return []
    const matches = subject ? await client.search({ subject }, { uid: true }) : undefined
    if (matches && !matches.length || matches === false) return []
    const range = matches ? matches.slice(-15) : `${Math.max(1, box.exists - 14)}:*`
    const messages = await client.fetchAll(range, { envelope: true }, { uid: !!matches })
    return messages.reverse().map(message => summarize(message, box.uidValidity))
  })
}

export async function appleMail(account: AppleAccount, id: string, signal: AbortSignal): Promise<ConnectedMail> {
  return mailbox(account, signal, async client => {
    const match = /^(\d{1,24}):(\d{1,12})$/.exec(id)
    if (!match || !client.mailbox || client.mailbox.uidValidity.toString() !== match[1]) throw new AccountError('Search the inbox again to refresh this message.')
    const message = await client.fetchOne(match[2], { envelope: true, source: { maxLength: 512_000 }, size: true }, { uid: true })
    if (!message || !message.source) throw new AccountError('That iCloud message is no longer available.')
    const parsed = await simpleParser(message.source, { skipTextToHtml: true, skipImageLinks: true })
    const body = parsed.text?.slice(0, 20_000) || '(No text body available.)'
    return { ...summarize(message, client.mailbox.uidValidity), body: message.size && message.size > message.source.length ? `${body}\n\n[Message preview truncated]` : body }
  })
}
