import type { AccountProvider, AccountSummary, ConnectedAccountsApi, ConnectedCalendar, ConnectedEvent, MailSummary } from '../shared/connected-accounts'
import { createEventReview } from './event-review'

declare global {
  interface Window { connectedAccounts: ConnectedAccountsApi }
}

const api = window.connectedAccounts
const eventReview = createEventReview((id, choice) => api.eventDecision(id, choice))
const eventDialog = document.createElement('dialog')
eventDialog.className = 'event-review-dialog'
eventDialog.setAttribute('aria-labelledby', eventReview.headingId)
eventDialog.append(eventReview.element)
document.body.append(eventDialog)
eventDialog.addEventListener('cancel', event => { event.preventDefault(); if (event.isTrusted) eventReview.choose('cancel') })
api.onEventReview(review => {
  const opened = eventReview.update(review)
  if (review && !eventDialog.open) eventDialog.showModal()
  if (opened) eventReview.element.focus({ preventScroll: true })
  if (!review && eventDialog.open) eventDialog.close()
})
const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
const input = (id: string) => element<HTMLInputElement>(id)
const text = (id: string, value: string) => { element(id).textContent = value }
const show = (id: string, visible: boolean) => { element(id).hidden = !visible }
const on = (id: string, action: () => void) => element(id).addEventListener('click', action)
const submit = (id: string, action: () => void) => element(id).addEventListener('submit', event => { event.preventDefault(); action() })
const calendarList = element<HTMLSelectElement>('calendar-list')
const workspace = element<HTMLFieldSetElement>('workspace')
const names = { google: 'Google', icloud: 'iCloud' }
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
let provider: AccountProvider = 'google'
let accounts: AccountSummary[] = []
let calendars: ConnectedCalendar[] = []
let editing = false
let busy = false

function status(message: string, error = false) {
  const node = element('status')
  node.textContent = message
  node.dataset.error = String(error)
}

async function run(message: string, work: () => Promise<void>) {
  if (busy) return
  busy = true
  workspace.disabled = true
  for (const source of ['google', 'icloud']) element<HTMLButtonElement>(`${source}-tab`).disabled = true
  status(message)
  try { await work() }
  catch (error) {
    const message = error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (?:AccountError|Error): /, '') : 'The request failed.'
    status(message, true)
  } finally {
    busy = false
    workspace.disabled = false
    for (const source of ['google', 'icloud']) element<HTMLButtonElement>(`${source}-tab`).disabled = false
  }
}

function selectedAccount() { return accounts.find(account => account.provider === provider) }

function render() {
  const account = selectedAccount()
  for (const source of ['google', 'icloud'] as const) {
    element(`${source}-tab`).setAttribute('aria-pressed', String(source === provider))
    text(`${source}-state`, accounts.find(item => item.provider === source)?.email ?? 'Not connected')
  }
  show('settings', !account || editing)
  show('connected', !!account && !editing)
  show('google-fields', provider === 'google')
  show('icloud-fields', provider === 'icloud')
  show('mail-address-field', input('mail-enabled').checked)
  input('events-enabled').disabled = !input('calendar-enabled').checked
  show('cancel-settings', !!account && editing)
  text('settings-title', `${account ? 'Change' : 'Connect'} ${names[provider]}${account ? ' access' : ''}`)
  text('setup-description', provider === 'google' ? 'Use a Desktop OAuth client, then sign in with Google in your browser.' : 'Use an app-specific password generated from your Apple Account.')
  text('connect', account ? 'Reconnect account' : 'Connect account')
  if (!account) return
  text('account-name', account.email)
  text('account-features', [account.calendar && 'Calendar', account.mail && 'Email', account.createEvents && 'Event creation'].filter(Boolean).join(' · '))
  show('calendar-panel', account.calendar)
  show('mail-content', account.mail)
  show('mail-disabled', !account.mail)
}

function clearPreviews() {
  calendars = []
  calendarList.replaceChildren()
  show('calendar-content', false)
  show('message', false)
  element('mail-results').replaceChildren()
  element('events').replaceChildren()
  text('message-body', '')
  input('subject').value = ''
  element<HTMLFormElement>('event-form').reset()
  element<HTMLDetailsElement>('new-event').open = false
}

function switchProvider(source: AccountProvider) {
  if (busy || provider === source) return
  provider = source
  editing = false
  element<HTMLFormElement>('connection-form').reset()
  clearPreviews()
  status('')
  render()
}

function result(title: string, detail: string, open?: () => void) {
  const item = document.createElement('li')
  const main = document.createElement('span')
  main.textContent = title
  const sub = document.createElement('small')
  sub.textContent = detail
  if (open) {
    const button = document.createElement('button')
    button.type = 'button'
    button.append(main, sub)
    button.onclick = open
    item.append(button)
  } else item.append(main, sub)
  return item
}

function formatDate(value: string, allDay = false) {
  if (!value) return ''
  const date = new Date(allDay ? `${value}T00:00:00` : value)
  if (!Number.isFinite(date.getTime())) return ''
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: allDay ? undefined : 'short' }).format(date)
}

function renderEvents(events: ConnectedEvent[]) {
  show('new-event', calendars.some(calendar => calendar.id === calendarList.value && calendar.writable))
  element('events').replaceChildren(...(events.length ? events.map(event => result(event.title,
    `${formatDate(event.start, event.allDay)}${event.allDay ? ' · All day' : ''}`)) : [result('No events in the next 30 days', '')]))
}

async function events() {
  element('events').replaceChildren()
  show('new-event', false)
  renderEvents(await api.events(provider, calendarList.value))
}

function loadEvents() { void run('Loading events…', async () => { await events(); status('') }) }

function readMail(message: MailSummary) {
  void run('Loading message…', async () => {
    show('message', false)
    const content = await api.readMail(provider, message.id)
    text('message-subject', content.subject)
    text('message-sender', [content.sender, formatDate(content.date)].filter(Boolean).join(' · '))
    text('message-body', content.body)
    show('message', true)
    status('')
  })
}

on('google-tab', () => switchProvider('google'))
on('icloud-tab', () => switchProvider('icloud'))
on('settings-help', () => { void run('', async () => api.openSetup(provider)) })
on('manage', () => {
  const account = selectedAccount()
  if (!account) return
  editing = true
  element<HTMLFormElement>('connection-form').reset()
  input('apple-email').value = account.email
  input('mail-enabled').checked = account.mail
  input('calendar-enabled').checked = account.calendar
  input('events-enabled').checked = account.createEvents
  render()
})
on('cancel-settings', () => { editing = false; render(); status('') })
input('mail-enabled').onchange = () => show('mail-address-field', input('mail-enabled').checked)
input('calendar-enabled').onchange = () => {
  input('events-enabled').disabled = !input('calendar-enabled').checked
  if (input('events-enabled').disabled) input('events-enabled').checked = false
}

submit('connection-form', () => {
  const googleFile = input('google-config').files?.[0]
  if (provider === 'google' && (!googleFile || googleFile.size > 32_768)) { status('Select your Google Desktop OAuth client JSON file.', true); return }
  const permissions = { mail: input('mail-enabled').checked, calendar: input('calendar-enabled').checked, createEvents: input('events-enabled').checked }
  if (!permissions.mail && !permissions.calendar) { status('Select email or calendar access.', true); return }
  const apple = { email: input('apple-email').value, mailAddress: input('apple-mail-address').value, password: input('apple-password').value, ...permissions }
  input('apple-password').value = ''
  void run(provider === 'google' ? 'Complete Google sign-in in your browser…' : 'Checking iCloud access…', async () => {
    accounts = provider === 'google' ? await api.connectGoogle({ clientConfig: await googleFile!.text(), ...permissions }) : await api.connectICloud(apple)
    editing = false
    element<HTMLFormElement>('connection-form').reset()
    clearPreviews()
    render()
    status('Account connected.')
  })
})

on('disconnect', () => { void run('', async () => {
  accounts = await api.disconnect(provider)
  if (!selectedAccount()) {
    clearPreviews()
    render()
    status('Account disconnected from this PC.')
  }
}) })

on('load-calendars', () => { void run('Loading calendars…', async () => {
  show('calendar-content', false)
  calendars = await api.calendars(provider)
  if (!calendars.length) { status('No calendars were returned for this account.'); return }
  calendarList.replaceChildren(...calendars.map(calendar => new Option(calendar.name, calendar.id)))
  show('calendar-content', true)
  await events()
  status('')
}) })
on('load-events', loadEvents)
calendarList.onchange = () => {
  element<HTMLDetailsElement>('new-event').open = false
  element<HTMLFormElement>('event-form').reset()
  loadEvents()
}

submit('event-form', () => { void run('Preparing event review…', async () => {
  const created = await api.createEvent(provider, { calendarId: calendarList.value, title: input('event-title').value,
    start: input('event-start').value, end: input('event-end').value })
  if (!created) { status('Event cancelled.'); return }
  element<HTMLFormElement>('event-form').reset()
  element<HTMLDetailsElement>('new-event').open = false
  try { await events(); status('Event created.') }
  catch { status('Event created. Refresh the calendar to see it.') }
}) })

submit('mail-form', () => { void run('Searching the inbox…', async () => {
  show('message', false)
  element('mail-results').replaceChildren()
  const messages = await api.searchMail(provider, input('subject').value.trim())
  element('mail-results').replaceChildren(...(messages.length ? messages.map(message => result(message.subject,
    [message.sender, formatDate(message.date)].filter(Boolean).join(' · '), () => readMail(message))) : [result('No matching messages', '')]))
  status('')
}) })

text('time-zone', zone)
void run('Checking saved accounts…', async () => {
  accounts = await api.accounts()
  render()
  status('')
})
