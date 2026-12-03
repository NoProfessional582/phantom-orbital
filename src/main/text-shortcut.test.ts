import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'

const main = readFileSync('src/main/index.ts', 'utf8')

test('registers the approved Ctrl+Shift+F13 text toggle, never the other app chords', () => {
  expect(main).not.toContain('CommandOrControl+Shift+Space')
  expect(main).toContain("globalShortcut.register('CommandOrControl+Shift+F13', toggleInput)")
  expect(main).not.toContain('CommandOrControl+Alt+Space')
})

test('focused fallback accepts only a non-repeated Ctrl+Shift+F13 key-down', () => {
  const expression = main.match(/if \((input.type === 'keyDown'.*)\) \{/)?.[1]
  expect(expression).toBeDefined()
  const accepts = new Function('input', `return ${expression}`)
  const input = { type: 'keyDown', isAutoRepeat: false, control: true, shift: true, alt: false, meta: false, code: 'F13' }
  expect(accepts(input)).toBe(true)
  for (const override of [{ shift: false }, { control: false }, { alt: true }, { meta: true }, { isAutoRepeat: true }, { type: 'keyUp' }, { code: 'Space' }]) {
    expect(accepts({ ...input, ...override })).toBe(false)
  }
})

test('unavailable notice names the approved chord', () => {
  expect(main).toContain('Ctrl+Shift+F13 is unavailable globally')
  expect(main).not.toContain('Ctrl+Alt+Space is unavailable globally')
})

test('native shortcut helper sends and describes Ctrl+Shift+F13', () => {
  const native = readFileSync('scripts/chat-native.ps1', 'utf8')
  expect(native).toContain("SendWait('^+{F13}')")
  expect(native).toContain("else{'Ctrl+Shift+F13'}")
  expect(native).not.toContain("SendWait('^% ')")
})

test('Text button help advertises Ctrl+Shift+F13', () => {
  const renderer = readFileSync('src/renderer/main.ts', 'utf8')
  expect(renderer).toContain("button.title = 'Text (Ctrl+Shift+F13)'")
})
