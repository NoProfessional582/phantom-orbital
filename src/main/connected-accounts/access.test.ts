import { mkdir, mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { accessibleAccounts, type Account, type AccountGrant } from './model'
import { ConnectedAccountsWindow } from './window'
import { createGoogleEvent } from './google'
import type { CalendarEventReview } from '../../shared/connected-accounts'

vi.mock('electron', () => ({
  safeStorage: {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (value: string) => Buffer.from(value),
    decryptStringAsync: async (value: Buffer) => ({ result: value.toString('utf8') }),
  },
}))
vi.mock('./google', async importOriginal => ({
  ...await importOriginal<typeof import('./google')>(),
  googleAccess: async () => 'test-access',
  googleCalendars: async () => [{ id: 'test-calendar', name: 'google@example.test', writable: true }],
  createGoogleEvent: vi.fn(async () => {}),
}))

const google: Account = { provider: 'google', email: 'google@example.test', mail: true, calendar: true, createEvents: true,
  client: { id: 'synthetic', secret: 'synthetic' }, refreshToken: 'synthetic' }
const apple: Account = { provider: 'icloud', email: 'icloud@example.test', mail: true, calendar: true, createEvents: true, password: 'synthetic' }
const grant: AccountGrant = { accounts: [{ provider: 'google', email: google.email, mail: true, calendar: true, createEvents: true }], mail: true, calendar: false }

async function withSavedAccounts(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'orb-account-access-'))
  const folder = join(root, 'connected-accounts')
  const file = join(folder, 'accounts.bin')
  try {
    await mkdir(folder)
    await writeFile(file, JSON.stringify({ accounts: [google, apple], attempts: [] }))
    await run(root)
  } finally {
    await rm(file, { force: true })
    await rmdir(folder)
    await rmdir(root)
  }
}

test('saved consent survives a restart, stays scoped to the backend, and revokes durably', async () => {
  await withSavedAccounts(async root => {
    const settings = new ConnectedAccountsWindow(root, () => false)
    expect(await settings.savedAccess('antigravity')).toBeUndefined()
    await Promise.all([settings.setAccess('antigravity', grant), settings.setAccess('claude-code', grant)])
    const afterRestart = new ConnectedAccountsWindow(root, () => false)
    expect(await afterRestart.savedAccess('antigravity')).toEqual({ accounts: [{ provider: 'google', email: google.email, mail: true, calendar: false, createEvents: false }], mail: true, calendar: false })
    expect(await afterRestart.savedAccess('claude-code')).toBeDefined()
    expect(await afterRestart.savedAccess('codex')).toBeUndefined()
    await afterRestart.setAccess('antigravity')
    const afterRevocation = new ConnectedAccountsWindow(root, () => false)
    expect(await afterRevocation.savedAccess('antigravity')).toBeUndefined()
    expect(await afterRevocation.savedAccess('claude-code')).toBeDefined()
    expect(await afterRevocation.availableAccounts()).toHaveLength(2)
  })
})

test('the in-app event review binds its decision to the active ID and originating surface', async () => {
  await withSavedAccounts(async root => {
    const window = new ConnectedAccountsWindow(root, () => false)
    const proposal = { account: grant.accounts[0], draft: { title: 'Dinner', calendarId: 'test-calendar',
      start: '2026-12-08T02:00:00.000Z', end: '2026-12-08T03:00:00.000Z', timeZone: 'America/Los_Angeles' } }
    const reviews: (CalendarEventReview | undefined)[] = []
    const signal = new AbortController()
    const result = window.reviewProposal(proposal, signal.signal, review => { reviews.push(review) })
    await vi.waitFor(() => expect(reviews[0]).toMatchObject({ title: 'Dinner', account: google.email, calendar: google.email, pending: false }))
    const id = reviews[0]!.id
    window.respondToEvent('settings', id, 'create')
    window.respondToEvent('orb', 'stale-id', 'create')
    expect(createGoogleEvent).not.toHaveBeenCalled()
    window.respondToEvent('orb', id, 'create')
    window.respondToEvent('orb', id, 'create')
    expect(await result).toBe(true)
    expect(createGoogleEvent).toHaveBeenCalledExactlyOnceWith('test-access', proposal.draft, expect.any(String), expect.any(AbortSignal))
    expect(reviews[1]).toMatchObject({ id, pending: true })
    expect(reviews.at(-1)).toBeUndefined()

    const cancelled = window.reviewProposal(proposal, signal.signal, review => { reviews.push(review) })
    await vi.waitFor(() => expect(reviews.at(-1)).toMatchObject({ pending: false }))
    signal.abort()
    expect(await cancelled).toBe(false)
    expect(reviews.at(-1)).toBeUndefined()
    expect(createGoogleEvent).toHaveBeenCalledTimes(1)
  })
})

test('an existing grant cannot expand to new accounts or permissions', () => {
  expect(accessibleAccounts(grant, [apple])).toBeUndefined()
  expect(accessibleAccounts(grant, [{ ...google, email: 'different@example.test' }])).toBeUndefined()
  expect(accessibleAccounts(grant, [{ ...google, mail: false }])).toBeUndefined()
  const calendar = accessibleAccounts({ accounts: [{ ...grant.accounts[0], createEvents: false }], mail: false, calendar: true }, [google])
  expect(calendar?.accounts[0]).toMatchObject({ calendar: true, createEvents: false, mail: false })
})
