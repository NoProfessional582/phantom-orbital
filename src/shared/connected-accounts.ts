export type AccountProvider = 'google' | 'icloud'

export interface AccountSummary {
  provider: AccountProvider
  email: string
  mail: boolean
  calendar: boolean
  createEvents: boolean
}

export interface ConnectedCalendar {
  id: string
  name: string
  writable: boolean
}

export interface ConnectedEvent {
  title: string
  start: string
  allDay: boolean
}

export interface MailSummary {
  id: string
  sender: string
  subject: string
  date: string
}

export interface ConnectedMail extends MailSummary {
  body: string
}

export interface EventInput {
  calendarId: string
  title: string
  start: string
  end: string
}

export interface CalendarEventReview {
  id: string
  title: string
  calendar: string
  account: string
  start: string
  end: string
  timeZone: string
  pending: boolean
}

export type CalendarEventChoice = 'create' | 'cancel'

export interface GoogleConnection {
  clientConfig: string
  mail: boolean
  calendar: boolean
  createEvents: boolean
}

export interface ICloudConnection {
  email: string
  mailAddress: string
  password: string
  mail: boolean
  calendar: boolean
  createEvents: boolean
}

export interface ConnectedAccountsApi {
  accounts(): Promise<AccountSummary[]>
  connectGoogle(input: GoogleConnection): Promise<AccountSummary[]>
  connectICloud(input: ICloudConnection): Promise<AccountSummary[]>
  disconnect(provider: AccountProvider): Promise<AccountSummary[]>
  calendars(provider: AccountProvider): Promise<ConnectedCalendar[]>
  events(provider: AccountProvider, calendarId: string): Promise<ConnectedEvent[]>
  createEvent(provider: AccountProvider, input: EventInput): Promise<boolean>
  eventDecision(id: string, choice: CalendarEventChoice): void
  onEventReview(callback: (review: CalendarEventReview | undefined) => void): () => void
  searchMail(provider: AccountProvider, subject: string): Promise<MailSummary[]>
  readMail(provider: AccountProvider, id: string): Promise<ConnectedMail>
  openSetup(provider: AccountProvider): Promise<void>
}
