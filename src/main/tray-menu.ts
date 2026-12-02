import type { ChatSnapshot } from '../shared/chat'
import type { BackendOption, BackendSelection } from './orb-config'

export type TrayMenuAction =
  | 'toggle-visibility'
  | 'new-conversation'
  | 'connected-accounts'
  | 'use-accounts'
  | 'recover'
  | 'restart-voice'
  | 'enroll-voice'
  | 'cancel-enrollment'
  | 'quit'

export type TrayMenuItemSpec =
  | { type: 'separator' }
  | { type: 'item'; id: TrayMenuAction; label: string; enabled: boolean }
  | { type: 'backend-menu'; label: string; enabled: boolean; backends: TrayBackend[] }

export type TrayMenuSnapshot = Pick<ChatSnapshot, 'state' | 'busy' | 'stopping' | 'voice'>

type TrayBackend = { label: string; choices: { label: string; checked: boolean; selection: BackendSelection }[] }
type TrayBackends = { active: BackendSelection['type']; options: BackendOption[] }

const BACKEND_LABELS = { antigravity: 'Antigravity', 'claude-code': 'Claude Code', codex: 'Codex', hermes: 'Hermes', openai: 'OpenAI-compatible' }

export function canChangeBackend({ busy, stopping, voice }: TrayMenuSnapshot): boolean {
  return !busy && !stopping && !voice?.enrolling && !voice?.speechActive
    && !['capturing', 'verifying', 'listening', 'transcribing', 'speaking'].includes(voice?.state ?? '')
}

function backendMenu(snapshot: TrayMenuSnapshot, { active, options }: TrayBackends): TrayMenuItemSpec {
  return {
    type: 'backend-menu', label: `AI backend and model · ${BACKEND_LABELS[active]}`, enabled: canChangeBackend(snapshot),
    backends: options.map(option => {
      const { type } = option
      const choices: TrayBackend['choices'] = option.models.map(model => ({ label: model, checked: active === type && option.model === model, selection: { type, model } }))
      if (type !== 'openai') {
        const label = type === 'hermes' ? 'Use configured profile' : type === 'antigravity' ? 'Orbital default' : 'CLI default'
        choices.unshift({ label, checked: active === type && option.model === undefined, selection: { type } })
      }
      return { label: BACKEND_LABELS[type], choices }
    })
  }
}

export function computeTrayMenuItems(snapshot: TrayMenuSnapshot, backends?: TrayBackends, accountAccess = false, accountAccessPending = false): TrayMenuItemSpec[] {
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

  if (backends) items.push(backendMenu(snapshot, backends))
  items.push({ type: 'item', id: 'connected-accounts', label: 'Email & Calendar…', enabled: true })
  if (backends && ['antigravity', 'claude-code', 'codex'].includes(backends.active)) {
    items.push({ type: 'item', id: 'use-accounts', label: accountAccess ? 'Turn off AI account access' : 'Turn on AI account access…',
      enabled: !accountAccessPending && (accountAccess || canChangeBackend(snapshot)) })
  }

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
