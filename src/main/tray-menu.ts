import type { ChatSnapshot } from '../shared/chat'

export type TrayMenuAction =
  | 'toggle-visibility'
  | 'new-conversation'
  | 'recover'
  | 'restart-voice'
  | 'enroll-voice'
  | 'cancel-enrollment'
  | 'quit'

export type TrayMenuItemSpec =
  | { type: 'separator' }
  | { type: 'item'; id: TrayMenuAction; label: string; enabled: boolean }

export type TrayMenuSnapshot = Pick<ChatSnapshot, 'state' | 'busy' | 'stopping' | 'voice'>

export function computeTrayMenuItems(snapshot: TrayMenuSnapshot): TrayMenuItemSpec[] {
  const voice = snapshot.voice
  const enrolling = !!voice?.enrolling
  const enrollEnabled = Boolean(
    voice?.ready
    && voice.enabled
    && !voice.muted
    && !snapshot.busy
    && !voice.speechActive
    && ['idle', 'listening'].includes(voice.state)
  )
  const enrollLabel = enrolling
    ? `Cancel enrollment ${voice?.enrollmentCount || 0}/6`
    : voice?.registered
      ? 'Re-enroll voice'
      : 'Enroll voice'

  const items: TrayMenuItemSpec[] = [
    { type: 'item', id: 'toggle-visibility', label: 'Show / hide orb', enabled: true },
    { type: 'separator' },
    { type: 'item', id: 'new-conversation', label: 'New conversation', enabled: !snapshot.stopping },
  ]

  if (snapshot.busy && snapshot.state === 'offline') {
    items.push({ type: 'item', id: 'recover', label: 'Check run', enabled: true })
  }
  if (!voice?.ready) {
    items.push({ type: 'item', id: 'restart-voice', label: 'Restart local voice', enabled: true })
  }

  items.push(
    { type: 'item', id: enrolling ? 'cancel-enrollment' : 'enroll-voice', label: enrollLabel, enabled: enrollEnabled },
    { type: 'separator' },
    { type: 'item', id: 'quit', label: 'Quit', enabled: true },
  )

  return items
}

export function trayMenuKey(items: TrayMenuItemSpec[]): string {
  return JSON.stringify(items)
}
