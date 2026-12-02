import { BrowserWindow, dialog, ipcMain, safeStorage, shell } from 'electron'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import type { AccountProvider, AccountSummary, CalendarEventReview, ConnectedAccountsApi } from '../../shared/connected-accounts'
import { accessibleAccounts, AccountError, parseDraft, required, summary, type Account, type AccountBackend, type AccountGrant, type EventDraft } from './model'
import type { AccountTools, EventProposal } from './mcp'
import { connectGoogle, createGoogleEvent, googleAccess, googleCalendars, googleEvents, googleMail, googleSearch, revokeGoogle } from './google'
import { appleCalendars, appleEvents, appleMail, appleSearch, connectICloud, createAppleEvent } from './icloud'
import { trustedControl } from '../approval-controls'

type Attempt = { key: string; id: string; time: number }
interface SavedAccounts { accounts: Account[]; attempts: Attempt[]; grants?: Partial<Record<AccountBackend, AccountGrant>> }
type AccountRequest = Exclude<keyof ConnectedAccountsApi, 'eventDecision' | 'onEventReview'>
type ReviewOrigin = 'orb' | 'settings'
type ShowEventReview = (review: CalendarEventReview | undefined) => void

function removeAccountGrants(saved: SavedAccounts, provider: AccountProvider) {
  for (const [backend, grant] of Object.entries(saved.grants ?? {})) {
    const accounts = grant.accounts.filter(account => account.provider !== provider)
    if (accounts.length) saved.grants![backend as AccountBackend] = { ...grant, accounts }
    else delete saved.grants![backend as AccountBackend]
  }
}

const title = 'Email & Calendar'
const help = {
  google: 'https://developers.google.com/identity/protocols/oauth2/native-app#prerequisites',
  icloud: 'https://support.apple.com/en-us/102654',
}

function provider(value: unknown): AccountProvider {
  if (value !== 'google' && value !== 'icloud') throw new AccountError('Choose Google or iCloud.')
  return value
}

function connected(saved: SavedAccounts, source: unknown) {
  const account = saved.accounts.find(account => account.provider === provider(source))
  if (!account) throw new AccountError('Connect this account first.')
  return account
}

class AccountFile {
  private writes = Promise.resolve()
  constructor(private readonly path: string) {}

  async load(): Promise<SavedAccounts> {
    try {
      const buffer = await readFile(this.path)
      const { result } = await safeStorage.decryptStringAsync(buffer)
      const data = JSON.parse(result)
      if (!Array.isArray(data?.accounts) || !Array.isArray(data?.attempts)) throw new Error()
      return data
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { accounts: [], attempts: [] }
      throw new AccountError('Orbital could not unlock the connected account settings.')
    }
  }

  update<T>(change: (data: SavedAccounts) => T): Promise<T> {
    const write = this.writes.then(async () => {
      const data = await this.load()
      const result = change(data)
      await this.save(data)
      return result
    })
    this.writes = write.then(() => {}, () => {})
    return write
  }

  private async save(data: SavedAccounts) {
    if (!(await safeStorage.isAsyncEncryptionAvailable())) throw new AccountError('Windows-protected credential storage is unavailable.')
    const payload = await safeStorage.encryptStringAsync(JSON.stringify(data))
    await mkdir(dirname(this.path), { recursive: true })
    const temp = `${this.path}.${randomUUID()}.tmp`
    try { await writeFile(temp, payload, { flag: 'wx' }); await rename(temp, this.path) }
    finally { await unlink(temp).catch(() => {}) }
  }
}

export class ConnectedAccountsWindow {
  private window?: BrowserWindow
  private active?: AbortController
  private eventDecision?: { id: string; origin: ReviewOrigin; finish: (approved: boolean) => void }
  private registered = false
  private readonly file: AccountFile
  private readonly handlers: Record<AccountRequest, (saved: SavedAccounts, signal: AbortSignal, ...args: unknown[]) => Promise<unknown>>

  constructor(userData: string, private readonly isLocked: () => boolean, private readonly accessChanged = () => {}) {
    this.file = new AccountFile(join(userData, 'connected-accounts', 'accounts.bin'))
    this.handlers = {
      accounts: async (saved: SavedAccounts) => saved.accounts.map(summary),
      connectGoogle: async (_saved: SavedAccounts, signal: AbortSignal, input: unknown) => this.saveConnection(await connectGoogle(input, shell.openExternal, signal), signal),
      connectICloud: async (_saved: SavedAccounts, signal: AbortSignal, input: unknown) => this.saveConnection(await connectICloud(input, signal), signal),
      disconnect: async (saved: SavedAccounts, signal: AbortSignal, source: unknown) => {
        const account = connected(saved, source)
        const confirmed = await this.confirm(`Disconnect ${account.email}?`, 'Orbital will remove the saved account credentials from this PC.', 'Disconnect')
        if (confirmed && !signal.aborted) {
          const accounts = await this.file.update(data => {
            data.accounts = data.accounts.filter(item => item.provider !== account.provider)
            removeAccountGrants(data, account.provider)
            return data.accounts.map(summary)
          }).finally(this.accessChanged)
          if (account.provider === 'google') await revokeGoogle(account, signal).catch(() => false)
          return accounts
        }
        return saved.accounts.map(summary)
      },
      calendars: async (saved: SavedAccounts, signal: AbortSignal, source: unknown) => {
        const account = connected(saved, source)
        if (!account.calendar) throw new AccountError('Enable Calendar when connecting this account.')
        const calendars = account.provider === 'google' ? await googleCalendars(await googleAccess(account, signal), signal) : await appleCalendars(account, signal)
        return calendars.map(calendar => ({ ...calendar, writable: account.createEvents && calendar.writable }))
      },
      events: async (saved: SavedAccounts, signal: AbortSignal, source: unknown, value: unknown) => {
        const account = connected(saved, source)
        if (!account.calendar) throw new AccountError('Enable Calendar when connecting this account.')
        const id = required(value, 512, 'Choose a calendar.')
        const start = new Date()
        const end = new Date(start.getTime() + 30 * 86_400_000)
        return account.provider === 'google' ? googleEvents(await googleAccess(account, signal), id, start.toISOString(), end.toISOString(), signal)
          : appleEvents(account, id, start.toISOString(), end.toISOString(), signal)
      },
      createEvent: (saved: SavedAccounts, signal: AbortSignal, source: unknown, input: unknown) => {
        const contents = this.window?.webContents
        return this.createEvent(saved, signal, source, parseDraft(input), 'settings', review => {
          if (contents && !contents.isDestroyed()) contents.send('accounts:event-review', review)
        })
      },
      searchMail: async (saved: SavedAccounts, signal: AbortSignal, source: unknown, value: unknown) => {
        const account = connected(saved, source)
        if (!account.mail) throw new AccountError('Enable Mail when connecting this account.')
        const subject = value === '' ? '' : required(value, 120, 'Search with up to 120 characters.')
        return account.provider === 'google' ? googleSearch(await googleAccess(account, signal), subject, signal) : appleSearch(account, subject, signal)
      },
      readMail: async (saved: SavedAccounts, signal: AbortSignal, source: unknown, value: unknown) => {
        const account = connected(saved, source)
        if (!account.mail) throw new AccountError('Enable Mail when connecting this account.')
        const id = required(value, 128, 'Choose a message.')
        return account.provider === 'google' ? googleMail(await googleAccess(account, signal), id, signal) : appleMail(account, id, signal)
      },
      openSetup: async (_saved: SavedAccounts, _signal: AbortSignal, source: unknown) => shell.openExternal(help[provider(source)]),
    }
  }

  private registerHandlers() {
    if (this.registered) return
    this.registered = true
    ipcMain.on('accounts:event-decision', (event, id: unknown, choice: unknown) => {
      if (this.window?.isVisible() && trustedControl(event, this.window.webContents, this.isLocked())) this.respondToEvent('settings', id, choice)
    })
    for (const [name, handler] of Object.entries(this.handlers)) {
      ipcMain.handle(`accounts:${name}`, async (event, ...args) => {
        if (!trustedControl(event, this.window?.webContents, this.isLocked())) throw new AccountError('Open Email & Calendar from the tray to continue.')
        if (this.active) throw new AccountError('Wait for the current account operation to finish.')
        const controller = new AbortController()
        this.active = controller
        try {
          const result = await handler(await this.file.load(), controller.signal, ...args)
          controller.signal.throwIfAborted()
          return result
        } catch (error) {
          if (controller.signal.aborted) throw new AccountError('Account operation cancelled.')
          if (error instanceof AccountError) throw error
          throw new AccountError('The account request failed. Check the connection and try again.')
        } finally { this.active = undefined }
      })
    }
  }

  async availableAccounts() { return (await this.file.load()).accounts.map(summary) }

  async savedAccess(backend: AccountBackend): Promise<AccountGrant | undefined> {
    const data = await this.file.load()
    return accessibleAccounts(data.grants?.[backend], data.accounts.map(summary))
  }

  async setAccess(backend: AccountBackend, grant?: AccountGrant): Promise<AccountGrant | undefined> {
    return this.file.update(data => {
      const access = accessibleAccounts(grant, data.accounts.map(summary))
      data.grants ??= {}
      if (access) data.grants[backend] = access
      else delete data.grants[backend]
      return access
    })
  }

  agentTools(): AccountTools {
    const call = async <K extends 'calendars' | 'events' | 'searchMail' | 'readMail'>(name: K, expected: AccountSummary, signal: AbortSignal, ...args: unknown[]): Promise<Awaited<ReturnType<ConnectedAccountsApi[K]>>> => {
      signal.throwIfAborted()
      if (this.isLocked()) throw new AccountError('Account access ended when Windows locked.')
      const saved = await this.file.load()
      const account = connected(saved, expected.provider)
      if (account.email !== expected.email) throw new AccountError('The connected account changed.')
      signal.throwIfAborted()
      return await this.handlers[name](saved, signal, expected.provider, ...args) as Awaited<ReturnType<ConnectedAccountsApi[K]>>
    }
    return {
      calendars: (account, signal) => call('calendars', account, signal),
      events: (account, calendar, signal) => call('events', account, signal, calendar),
      search: (account, subject, signal) => call('searchMail', account, signal, subject),
      mail: (account, id, signal) => call('readMail', account, signal, id),
    }
  }

  async reviewProposal(proposal: EventProposal, signal: AbortSignal, show: ShowEventReview) {
    if (this.active) throw new AccountError('Finish the current account operation before creating an event.')
    const operation = new AbortController()
    this.active = operation
    try {
      const saved = await this.file.load()
      const account = connected(saved, proposal.account.provider)
      if (account.email !== proposal.account.email) throw new AccountError('The connected account changed.')
      return await this.createEvent(saved, AbortSignal.any([signal, operation.signal]), account.provider, proposal.draft, 'orb', show)
    } finally { this.active = undefined }
  }

  respondToEvent(origin: ReviewOrigin, id: unknown, choice: unknown) {
    const decision = this.eventDecision
    if (this.isLocked() || !decision || decision.origin !== origin || decision.id !== id || (choice !== 'create' && choice !== 'cancel')) return
    decision.finish(choice === 'create')
  }

  private confirmEvent(review: CalendarEventReview, signal: AbortSignal, origin: ReviewOrigin, show: ShowEventReview) {
    if (this.isLocked() || signal.aborted) return Promise.resolve(false)
    return new Promise<boolean>((resolve, reject) => {
      const onAbort = () => finish(false)
      const finish = (approved: boolean) => {
        signal.removeEventListener('abort', onAbort)
        this.eventDecision = undefined
        resolve(approved)
      }
      this.eventDecision = { id: review.id, origin, finish }
      signal.addEventListener('abort', onAbort, { once: true })
      try { show(review) } catch (error) { reject(error); finish(false) }
    })
  }

  show() {
    if (this.isLocked()) return
    this.registerHandlers()
    if (this.window) { this.window.show(); this.window.focus(); return }
    const window = new BrowserWindow({ title, width: 840, height: 720, minWidth: 630, minHeight: 500,
      backgroundColor: '#10181d', show: false, autoHideMenuBar: true,
      webPreferences: { preload: join(import.meta.dirname, '../preload/accounts.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true },
    })
    this.window = window
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    window.webContents.on('will-navigate', event => event.preventDefault())
    window.webContents.on('will-frame-navigate', event => event.preventDefault())
    window.once('ready-to-show', () => { if (!this.isLocked()) window.show() })
    window.once('closed', () => { this.active?.abort(); this.window = undefined })
    const dev = process.env.ELECTRON_RENDERER_URL
    void (dev ? window.loadURL(`${dev}/accounts.html`) : window.loadFile(join(import.meta.dirname, '../renderer/accounts.html')))
      .catch(() => { if (!window.isDestroyed()) window.destroy() })
  }

  close() {
    this.active?.abort()
    this.window?.close()
  }

  private async saveConnection(account: Account, signal: AbortSignal) {
    signal.throwIfAborted()
    return this.file.update(saved => {
      const previous = saved.accounts.find(entry => entry.provider === account.provider)
      if (previous && previous.email !== account.email) removeAccountGrants(saved, account.provider)
      saved.accounts = [...saved.accounts.filter(entry => entry.provider !== account.provider), account]
      return saved.accounts.map(summary)
    }).finally(this.accessChanged)
  }

  private async confirm(message: string, detail: string, action: string, signal?: AbortSignal, parent = this.window) {
    if (this.isLocked() || signal?.aborted) return false
    const options: Electron.MessageBoxOptions = { title, type: 'question', message, detail,
      buttons: ['Cancel', action], defaultId: 0, cancelId: 0, noLink: true, signal }
    const { response } = parent && !parent.isDestroyed() ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options)
    return response === 1 && !this.isLocked() && !signal?.aborted
  }

  private async createEvent(saved: SavedAccounts, signal: AbortSignal, source: unknown, draft: EventDraft, origin: ReviewOrigin, show: ShowEventReview) {
    const account = connected(saved, source)
    if (!account.createEvents) throw new AccountError('Enable event creation when connecting this account.')
    signal.throwIfAborted()
    const access = account.provider === 'google' ? await googleAccess(account, signal) : ''
    const calendars = account.provider === 'google' ? await googleCalendars(access, signal) : await appleCalendars(account, signal)
    const calendar = calendars.find(value => value.id === draft.calendarId)
    if (!calendar?.writable) throw new AccountError('Choose a calendar you can write to.')
    const review: CalendarEventReview = { id: randomUUID(), title: draft.title, account: account.email, calendar: calendar.name,
      start: draft.start, end: draft.end, timeZone: draft.timeZone, pending: false }
    try {
      if (!await this.confirmEvent(review, signal, origin, show)) return false
      signal.throwIfAborted()
      show({ ...review, pending: true })

      // Record before the write so an uncertain provider response can be retried after restart.
      const key = createHash('sha256').update(JSON.stringify([account.provider, account.email, draft])).digest('hex')
      const attempt = await this.file.update(data => {
        const existing = data.attempts.find(value => value.key === key)
        const attempt = existing ?? { key, id: randomUUID().replaceAll('-', ''), time: Date.now() }
        data.attempts = [attempt, ...data.attempts.filter(item => item.key !== key)].slice(0, 12)
        return attempt
      })
      signal.throwIfAborted()
      if (account.provider === 'google') await createGoogleEvent(access, draft, attempt.id, signal)
      else await createAppleEvent(account, draft, attempt.id, signal)
      await this.file.update(data => { data.attempts = data.attempts.filter(value => value.key !== key) })
      return true
    } finally { show(undefined) }
  }
}
