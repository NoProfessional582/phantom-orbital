import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { expect, test, vi } from 'vitest'
import { AccountError } from './model'
import { startAccountMcp, type AccountTools } from './mcp'
import type { AccountSummary } from '../../shared/connected-accounts'

const google: AccountSummary = { provider: 'google', email: 'google@example.test', calendar: true, mail: true, createEvents: true }
const icloud: AccountSummary = { provider: 'icloud', email: 'icloud@example.test', calendar: true, mail: true, createEvents: false }

function fixture(): AccountTools {
  return {
    calendars: vi.fn(async account => [{ id: 'private-provider-calendar', name: 'Home', writable: account.createEvents }]),
    events: vi.fn(async () => [{ title: 'Design review', allDay: false, start: '2026-12-01T18:00:00Z' }]),
    search: vi.fn(async account => {
      if (account.provider === 'icloud') throw new AccountError('Fixture unavailable')
      return [{ id: 'private-provider-message', sender: 'Test sender', subject: 'Dinner', date: '' }]
    }),
    mail: vi.fn(async () => ({ id: 'private-provider-message', sender: 'Test sender', subject: 'Dinner', date: '', body: 'A'.repeat(9000) })),
  }
}

test('one request exposes only authorized account tools, rejects browser origins, and closes on cancellation', async () => {
  const abort = new AbortController()
  const tools = fixture()
  const propose = vi.fn()
  const endpoint = await startAccountMcp({ accounts: [google, icloud], mail: true, calendar: false }, tools, abort.signal, propose)
  const { url, token } = endpoint.config
  const client = new Client({ name: 'fixture', version: '1.0.0' })
  const transport = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } })
  try {
    expect((await fetch(url)).status).toBe(403)
    expect((await fetch(url, { headers: { Authorization: `Bearer ${token}`, Origin: 'https://untrusted.example.test' } })).status).toBe(403)
    await client.connect(transport)
    expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(['search_mail', 'read_mail'])
    expect(endpoint.ready()).toBe(true)
    const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args })
    expect(await call('read_mail', { message: 'm1' })).toMatchObject({ isError: true })
    const found = JSON.stringify(await call('search_mail', { subject: 'Dinner' }))
    expect(found).toContain('m1')
    expect(found).toContain('icloud')
    expect(found).not.toContain('private-provider-message')
    const message = JSON.stringify(await call('read_mail', { message: 'm1' }))
    expect(message).toContain('A'.repeat(8000))
    expect(message).not.toContain('A'.repeat(8001))
    expect(tools.mail).toHaveBeenCalledTimes(1)
    expect(propose).not.toHaveBeenCalled()
    abort.abort()
    await expect(fetch(url)).rejects.toThrow()
  } finally { await client.close(); endpoint.close() }
})

test('calendars expose references and stage one event for review without performing a write', async () => {
  const propose = vi.fn()
  const endpoint = await startAccountMcp({ accounts: [google], mail: false, calendar: true }, fixture(), new AbortController().signal, propose)
  const client = new Client({ name: 'fixture', version: '1.0.0' })
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(endpoint.config.url), { requestInit: { headers: { Authorization: `Bearer ${endpoint.config.token}` } } }))
    const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args })
    expect(await call('list_events', { calendar: 'c1' })).toMatchObject({ isError: true })
    expect(JSON.stringify(await call('list_calendars', {}))).toContain('c1')
    expect(JSON.stringify(await call('list_events', { calendar: 'c1' }))).toContain('Design review')
    const proposed = await call('propose_event', { calendar: 'c1', title: 'Dinner', start: '2026-12-08T12:00', end: '2026-12-08T13:00' })
    expect(JSON.stringify(proposed)).toContain('awaiting_desktop_review')
    expect(propose).toHaveBeenCalledWith(expect.objectContaining({ account: google, draft: expect.objectContaining({ calendarId: 'private-provider-calendar', title: 'Dinner' }) }))
  } finally { await client.close(); endpoint.close() }
})

test('propose_event refuses accounts whose grant does not allow event creation', async () => {
  const propose = vi.fn()
  // iCloud later gained event creation on the saved account, but this grant predates it.
  const tools = { ...fixture(), calendars: vi.fn(async () => [{ id: 'private-provider-calendar', name: 'Home', writable: true }]) }
  const endpoint = await startAccountMcp({ accounts: [google, icloud], mail: false, calendar: true }, tools, new AbortController().signal, propose)
  const client = new Client({ name: 'fixture', version: '1.0.0' })
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(endpoint.config.url), { requestInit: { headers: { Authorization: `Bearer ${endpoint.config.token}` } } }))
    const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args })
    const listed = JSON.parse(((await call('list_calendars', { provider: 'icloud' })).content as { text: string }[])[0].text)
    const reference = listed.items[0].reference
    const proposed = await call('propose_event', { calendar: reference, title: 'Dinner', start: '2026-12-08T12:00', end: '2026-12-08T13:00' })
    expect(proposed).toMatchObject({ isError: true })
    expect(propose).not.toHaveBeenCalled()
  } finally { await client.close(); endpoint.close() }
})
