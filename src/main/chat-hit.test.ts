import { expect, test } from 'vitest'
import { chatHit, validGeometry } from './chat-hit'
const origin = { x: 0, y: 0 }
const both = { input: true, captions: true }
const captions = { input: false, captions: true }
const input = { input: true, captions: false }
const none = { input: false, captions: false }

test('visible controls, captions and text box accept input, transparent corners stay click-through', () => {
  expect(chatHit({ x: 30, y: 310 }, origin, both, false)).toBe(false)
  expect(chatHit({ x: 30, y: 480 }, origin, both, false)).toBe(false)
  expect(chatHit({ x: 30, y: 310 }, origin, both)).toBe(true)
  expect(chatHit({ x: 14, y: 277 }, origin, none)).toBe(true)
  expect(chatHit({ x: 30, y: 480 }, origin, both)).toBe(true)
  expect(chatHit({ x: 30, y: 350 }, origin, captions)).toBe(false)
  expect(chatHit({ x: 30, y: 380 }, origin, captions)).toBe(true)
  expect(chatHit({ x: 30, y: 480 }, origin, captions)).toBe(false)
  expect(chatHit(origin, origin, both)).toBe(false)
  expect(chatHit({ x: 319, y: 519 }, origin, both)).toBe(false)
  expect(chatHit({ x: 330, y: 480 }, { x: 300, y: 100 }, captions)).toBe(true)
})

const geometry = {
  controls: { x: 20, y: 265, width: 280, height: 36 }, captions: { x: 16, y: 310, width: 288, height: 120 },
  approval: { x: 16, y: 310, width: 288, height: 110 }, input: { x: 16, y: 436, width: 288, height: 38 },
}

test('reported composer bounds drive native hit testing only while visible', () => {
  expect(chatHit({ x: 40, y: 350 }, origin, captions, true, geometry)).toBe(true)
  expect(chatHit({ x: 40, y: 450 }, origin, input, true, geometry)).toBe(true)
  expect(chatHit({ x: 40, y: 450 }, origin, none, true, geometry)).toBe(false)
  expect(chatHit({ x: 40, y: 350 }, origin, captions, false, geometry)).toBe(false)
  expect(validGeometry(geometry)).toBe(true)
  expect(validGeometry({ ...geometry, controls: { x: 300, y: 490, width: 40, height: 40 } })).toBe(false)
  expect(validGeometry({ ...geometry, input: { x: NaN, y: 0, width: 20, height: 20 } })).toBe(false)
})

test('the approval card receives clicks while the previous caption and composer bounds are inactive', () => {
  const approval = { ...both, approval: true }
  expect(chatHit({ x: 170, y: 415 }, origin, approval, true, geometry)).toBe(true)
  expect(chatHit({ x: 40, y: 350 }, origin, none, true, geometry)).toBe(false)
  expect(chatHit({ x: 40, y: 425 }, origin, approval, true, geometry)).toBe(false)
  expect(chatHit({ x: 40, y: 450 }, origin, approval, true, geometry)).toBe(false)
  expect(validGeometry({ ...geometry, approval: { x: 16, y: 410, width: 288, height: 135 } })).toBe(false)
})
