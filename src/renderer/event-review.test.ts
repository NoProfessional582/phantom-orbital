import { expect, test } from 'vitest'
import { eventReviewRows } from './event-review'
import type { CalendarEventReview } from '../shared/connected-accounts'

const review: CalendarEventReview = { id: 'test', title: 'Dinner', calendar: 'person@example.test', account: 'Person@example.test',
  start: '2026-12-08T02:00:00Z', end: '2026-12-08T03:00:00Z', timeZone: 'America/Los_Angeles', pending: false }

test('matching account and calendar labels and a same-day date appear once', () => {
  const rows = eventReviewRows(review, 'en-US')
  expect(rows.map(([label]) => label)).toEqual(['Calendar & account', 'Date', 'Time', 'Time zone'])
  expect(rows[0][1]).toBe(review.account)
  expect(rows[1][1]).toBe('Dec 7, 2026')
})

test('different calendar names and events spanning local dates keep both destinations and dates clear', () => {
  const rows = eventReviewRows({ ...review, calendar: 'Personal', end: '2026-12-09T03:00:00Z' }, 'en-US')
  expect(rows.map(([label]) => label)).toEqual(['Calendar', 'Account', 'Starts', 'Ends', 'Time zone'])
  expect(rows[2][1]).toContain('Dec 7, 2026')
  expect(rows[3][1]).toContain('Dec 8, 2026')
})
