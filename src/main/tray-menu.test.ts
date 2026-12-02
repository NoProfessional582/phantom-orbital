import { expect, test } from 'vitest'
import type { VoiceSnapshot } from '../shared/voice'
import { computeTrayMenuItems, trayMenuKey, type TrayMenuSnapshot } from './tray-menu'

function baseVoice(overrides: Partial<VoiceSnapshot> = {}): VoiceSnapshot {
  return {
    mode: 'voice',
    nextMode: 'active',
    activation: false,
    enabled: true,
    ready: true,
    muted: false,
    state: 'idle',
    level: 0,
    notice: '',
    device: 'cpu',
    hotkeyAvailable: true,
    muteShortcutAvailable: true,
    ...overrides,
  }
}

function baseSnapshot(overrides: Partial<TrayMenuSnapshot> = {}): TrayMenuSnapshot {
  return {
    state: 'idle',
    busy: false,
    stopping: false,
    voice: baseVoice(),
    ...overrides,
  }
}

test('default tray menu includes email and calendar settings', () => {
  expect(computeTrayMenuItems(baseSnapshot())).toEqual([
    { type: 'item', id: 'toggle-visibility', label: 'Show / hide orb', enabled: true },
    { type: 'separator' },
    { type: 'item', id: 'new-conversation', label: 'New conversation', enabled: true },
    { type: 'item', id: 'connected-accounts', label: 'Email & Calendar…', enabled: true },
    { type: 'item', id: 'enroll-voice', label: 'Enroll voice', enabled: true },
    { type: 'separator' },
    { type: 'item', id: 'quit', label: 'Quit', enabled: true },
  ])
})

test('New conversation disables while stopping', () => {
  const items = computeTrayMenuItems(baseSnapshot({ stopping: true }))
  expect(items.find(i => i.type === 'item' && i.id === 'new-conversation')).toEqual({
    type: 'item', id: 'new-conversation', label: 'New conversation', enabled: false,
  })
})

test('Check run appears only when busy and offline', () => {
  expect(computeTrayMenuItems(baseSnapshot({ busy: false, state: 'offline' })).some(i => i.type === 'item' && i.id === 'recover')).toBe(false)
  expect(computeTrayMenuItems(baseSnapshot({ busy: true, state: 'working' })).some(i => i.type === 'item' && i.id === 'recover')).toBe(false)
  expect(computeTrayMenuItems(baseSnapshot({ busy: true, state: 'offline' })).find(i => i.type === 'item' && i.id === 'recover')).toEqual({
    type: 'item', id: 'recover', label: 'Check run', enabled: true,
  })
})

test('Restart local voice appears only when voice is not ready', () => {
  expect(computeTrayMenuItems(baseSnapshot({ voice: baseVoice({ ready: true }) })).some(i => i.type === 'item' && i.id === 'restart-voice')).toBe(false)
  expect(computeTrayMenuItems(baseSnapshot({ voice: baseVoice({ ready: false }) })).find(i => i.type === 'item' && i.id === 'restart-voice')).toEqual({
    type: 'item', id: 'restart-voice', label: 'Restart local voice', enabled: true,
  })
  expect(computeTrayMenuItems(baseSnapshot({ voice: undefined })).find(i => i.type === 'item' && i.id === 'restart-voice')).toEqual({
    type: 'item', id: 'restart-voice', label: 'Restart local voice', enabled: true,
  })
})

test('Enroll voice reflects registered, enrolling progress, and enabled conditions', () => {
  const registered = computeTrayMenuItems(baseSnapshot({ voice: baseVoice({ registered: true }) }))
  expect(registered.find(i => i.type === 'item' && i.id === 'enroll-voice')).toEqual({
    type: 'item', id: 'enroll-voice', label: 'Re-enroll voice', enabled: true,
  })

  const enrolling = computeTrayMenuItems(baseSnapshot({ voice: baseVoice({ enrolling: true, enrollmentCount: 3, state: 'listening' }) }))
  expect(enrolling.find(i => i.type === 'item' && i.id === 'cancel-enrollment')).toEqual({
    type: 'item', id: 'cancel-enrollment', label: 'Cancel enrollment 3/6', enabled: true,
  })

  const disabledCases: Partial<TrayMenuSnapshot>[] = [
    { voice: undefined },
    { voice: baseVoice({ ready: false }) },
    { voice: baseVoice({ enabled: false }) },
    { voice: baseVoice({ muted: true }) },
    { busy: true },
    { voice: baseVoice({ speechActive: true }) },
    { voice: baseVoice({ state: 'transcribing' }) },
    { voice: baseVoice({ state: 'speaking' }) },
  ]
  for (const overrides of disabledCases) {
    const items = computeTrayMenuItems(baseSnapshot(overrides))
    const item = items.find(i => i.type === 'item' && (i.id === 'enroll-voice' || i.id === 'cancel-enrollment'))
    expect(item && item.type === 'item' && item.enabled).toBe(false)
  }
})

test('trayMenuKey stays equal across unrelated snapshot changes and changes when items change', () => {
  const a = trayMenuKey(computeTrayMenuItems(baseSnapshot({ voice: baseVoice({ level: 0.1 }) })))
  const b = trayMenuKey(computeTrayMenuItems(baseSnapshot({ voice: baseVoice({ level: 0.9 }) })))
  const c = trayMenuKey(computeTrayMenuItems(baseSnapshot({ voice: baseVoice({ enrolling: true, enrollmentCount: 1 }) })))
  expect(a).toBe(b)
  expect(a).not.toBe(c)
})

test('the backend menu marks the active backend and model and disables switching during a turn', () => {
  const options = [
    { type: 'antigravity' as const, models: ['gemini-4-hydrogen'] },
    { type: 'codex' as const, model: 'gpt-6.2-sol', models: ['gpt-6.2-sol', 'gpt-6.2-astra'] }
  ]
  const menu = (overrides: Partial<TrayMenuSnapshot> = {}) => computeTrayMenuItems(baseSnapshot(overrides), { active: 'codex', options })
    .find(item => item.type === 'backend-menu')
  expect(menu()).toMatchObject({ label: 'AI backend and model · Codex', enabled: true })
  expect(menu()?.backends.flatMap(backend => backend.choices.filter(choice => choice.checked))).toEqual([
    { label: 'gpt-6.2-sol', checked: true, selection: { type: 'codex', model: 'gpt-6.2-sol' } }
  ])
  expect(menu({ busy: true })).toMatchObject({ enabled: false })
  expect(menu({ voice: baseVoice({ state: 'transcribing' }) })).toMatchObject({ enabled: false })
  expect(menu({ voice: baseVoice({ state: 'armed' }) })).toMatchObject({ enabled: true })
})

test('the supported backend tray can revoke account access during a request', () => {
  const backends = { active: 'codex' as const, options: [] }
  const access = (snapshot: TrayMenuSnapshot, active = false, pending = false) => computeTrayMenuItems(snapshot, backends, active, pending)
    .find(item => item.type === 'item' && item.id === 'use-accounts')
  expect(access(baseSnapshot())).toMatchObject({ label: 'Turn on AI account access…', enabled: true })
  expect(access(baseSnapshot({ busy: true }), true)).toMatchObject({ label: 'Turn off AI account access', enabled: true })
  expect(access(baseSnapshot({ busy: true }))).toMatchObject({ enabled: false })
  expect(access(baseSnapshot(), true, true)).toMatchObject({ enabled: false })
})
