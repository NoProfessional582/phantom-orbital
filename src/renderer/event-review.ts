import type { CalendarEventChoice, CalendarEventReview } from '../shared/connected-accounts'
import './event-review.css'

export function eventReviewRows(review: CalendarEventReview, locale?: string) {
  const sameAccount = review.calendar.trim().toLowerCase() === review.account.trim().toLowerCase()
  const rows = sameAccount ? [['Calendar & account', review.account]] : [['Calendar', review.calendar], ['Account', review.account]]
  const start = new Date(review.start), end = new Date(review.end)
  const date = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: review.timeZone })
  const time = new Intl.DateTimeFormat(locale, { timeStyle: 'short', timeZone: review.timeZone })
  if (date.format(start) === date.format(end)) {
    rows.push(['Date', date.format(start)], ['Time', time.formatRange(start, end)])
  } else {
    const stamp = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short', timeZone: review.timeZone })
    rows.push(['Starts', stamp.format(start)], ['Ends', stamp.format(end)])
  }
  return [...rows, ['Time zone', review.timeZone]]
}

export function createEventReview(decide: (id: string, choice: CalendarEventChoice) => void) {
  const element = document.createElement('section')
  element.className = 'event-review'
  element.hidden = true
  element.tabIndex = -1
  const heading = document.createElement('h2')
  heading.id = 'event-review-heading'
  heading.textContent = 'Review calendar event'
  const details = document.createElement('div')
  details.className = 'event-review-content'
  const title = document.createElement('strong')
  title.className = 'event-review-title'
  const list = document.createElement('dl')
  details.append(title, list)
  const actions = document.createElement('div')
  actions.className = 'event-review-actions'
  const cancel = document.createElement('button'), create = document.createElement('button')
  cancel.type = create.type = 'button'
  cancel.textContent = 'Cancel'
  cancel.dataset.action = 'cancel-event'
  create.dataset.action = 'create-event'
  actions.append(cancel, create)
  element.append(heading, details, actions)
  let review: CalendarEventReview | undefined

  function choose(choice: CalendarEventChoice) {
    if (!review || review.pending || create.disabled) return
    cancel.disabled = create.disabled = true
    decide(review.id, choice)
  }

  cancel.addEventListener('click', event => { if (event.isTrusted) choose('cancel') })
  create.addEventListener('click', event => { if (event.isTrusted) choose('create') })
  return {
    element,
    headingId: heading.id,
    choose,
    update(next: CalendarEventReview | undefined) {
      const opened = !!next && next.id !== review?.id
      if (opened) {
        title.textContent = next.title
        list.replaceChildren(...eventReviewRows(next).flatMap(([label, value]) => {
          const term = document.createElement('dt'), description = document.createElement('dd')
          term.textContent = label
          description.textContent = value
          return [term, description]
        }))
        details.scrollTop = 0
      } else if (!next && review) {
        title.textContent = ''
        list.replaceChildren()
      }
      if (opened || next?.pending !== review?.pending) {
        cancel.disabled = create.disabled = !!next?.pending
        create.textContent = next?.pending ? 'Creating…' : 'Create event'
      }
      review = next
      element.hidden = !next
      return opened
    },
  }
}
