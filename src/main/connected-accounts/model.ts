import type { AccountSummary, EventInput } from '../../shared/connected-accounts'

export class AccountError extends Error {}

export const ACCOUNT_BACKENDS = { antigravity: 'Antigravity', 'claude-code': 'Claude Code', codex: 'Codex' } as const
export type AccountBackend = keyof typeof ACCOUNT_BACKENDS

export interface AccountGrant {
  accounts: AccountSummary[]
  mail: boolean
  calendar: boolean
}

export function accessibleAccounts(grant: AccountGrant | undefined, current: AccountSummary[]): AccountGrant | undefined {
  if (!grant || !Array.isArray(grant.accounts)) return
  const accounts = current.flatMap(account => {
    const approved = grant.accounts.find(candidate => candidate?.provider === account.provider && candidate.email === account.email)
    if (!approved) return []
    const mail = grant.mail === true && approved.mail === true && account.mail
    const calendar = grant.calendar === true && approved.calendar === true && account.calendar
    return mail || calendar ? [{ provider: account.provider, email: account.email, mail, calendar,
      createEvents: calendar && approved.createEvents === true && account.createEvents }] : []
  })
  if (accounts.length) return { accounts, mail: accounts.some(account => account.mail), calendar: accounts.some(account => account.calendar) }
}

export interface GoogleClient {
  id: string
  secret: string
}

export type Account = AccountSummary & (
  | { provider: 'google'; client: GoogleClient; refreshToken: string }
  | { provider: 'icloud'; password: string; mailAddress?: string }
)

export interface EventDraft extends EventInput {
  timeZone: string
}

export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new AccountError('Invalid account settings.')
  return value as Record<string, unknown>
}

export function required(value: unknown, limit: number, message: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > limit || /[\0\r\n]/.test(value)) throw new AccountError(message)
  return value.trim()
}

function parseLocalTime(value: unknown): Date {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) throw new AccountError('Choose a valid local date and time.')
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) throw new AccountError('Choose a valid local date and time.')
  const local = (time: Date) => new Date(time.getTime() - time.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
  if (local(date) !== value) throw new AccountError('That local time does not exist. Check the date or daylight-saving transition.')
  for (const hours of [-12, 12]) {
    const nearby = new Date(date.getTime() + hours * 3_600_000)
    const difference = nearby.getTimezoneOffset() - date.getTimezoneOffset()
    if (difference && local(new Date(date.getTime() + difference * 60_000)) === value) {
      throw new AccountError('That local time occurs twice during a daylight-saving transition. Choose a different time.')
    }
  }
  return date
}

export function parseDraft(value: unknown): EventDraft {
  const input = record(value)
  const calendarId = required(input.calendarId, 512, 'Choose a calendar.')
  const title = required(input.title, 160, 'Enter an event title of up to 160 characters.')
  const start = parseLocalTime(input.start)
  const end = parseLocalTime(input.end)
  if (end <= start) throw new AccountError('The event must end after it starts.')
  return { calendarId, title, start: start.toISOString(), end: end.toISOString(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }
}

export function summary({ provider, email, mail, calendar, createEvents }: Account): AccountSummary {
  return { provider, email, mail, calendar, createEvents }
}
