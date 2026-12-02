import { afterEach, expect, test, vi } from 'vitest'
import { ChatController } from './chat-controller'
import { VoiceController } from './voice-controller'

afterEach(() => vi.useRealTimers())

function fixture() {
  vi.useFakeTimers()
  const sent: Record<string, unknown>[] = [], sessions: number[] = []
  let session = 1, finish!: () => void, voice: VoiceController
  const chat = new ChatController({
    async start() { sessions.push(session); return `run-${sessions.length}` },
    async *events() { await new Promise<void>(resolve => { finish = resolve }); yield { data: { event: 'run.completed', output: 'A complete reply.' } } },
    async stop() {}, resetSession() { session++ }
  }, snapshot => voice.chatChanged(snapshot))
  voice = new VoiceController(chat, m => sent.push(m as Record<string, unknown>), () => {})
  voice.receive({ type: 'ready' }); voice.mode(true)
  voice.receive({ type: 'speaker', registered: true, enrolling: false, count: 0, message: '' })
  async function voiceTurn(followup?: string) {
    voice.receive(followup ? { type: 'state', state: 'followup', followup } : { type: 'state', state: 'listening' })
    voice.receive({ type: 'transcript', text: 'A synthetic question', ...(followup ? { followup } : {}) })
    await vi.advanceTimersByTimeAsync(0)
  }
  async function complete() { finish(); await vi.advanceTimersByTimeAsync(0) }
  function playback() {
    const stream = chat.snapshot.speech!.id
    voice.receive({ type: 'speech-ack', stream, seq: 0 })
    voice.receive({ type: 'speech-done', stream, played: true })
    return stream
  }
  /** Switch to Active (wake word) mode, the only mode with a hands-free follow-up. */
  function active() {
    voice.activation(true)
    const revision = [...sent].reverse().find(m => m.type === 'voice-mode')!.revision
    voice.receive({ type: 'mode-ready', mode: 'active', revision })
  }
  /** Idle tidies the orb's captions; the backend conversation stays. */
  const tidied = () => chat.snapshot.transcriptDismissed === true
  return { voice, chat, sent, sessions, voiceTurn, complete, playback, active, tidied }
}

test('push-to-talk never listens hands-free after a reply; idle tidies captions but keeps the conversation', async () => {
  const f = fixture()
  await f.voiceTurn(); await f.complete(); f.playback()
  expect(f.sent.some(x => x.type === 'followup')).toBe(false)
  await vi.advanceTimersByTimeAsync(4999)
  expect(f.tidied()).toBe(false)
  await vi.advanceTimersByTimeAsync(1)
  expect(f.tidied()).toBe(true)
  expect(f.chat.snapshot.notice).toBe('')
  await f.voiceTurn()
  expect(f.sessions).toEqual([1, 1])
})

test('Active mode opens follow-up only after final credited playback; its end keeps the conversation', async () => {
  const f = fixture()
  f.active()
  await f.voiceTurn(); await f.complete()
  const id = f.chat.snapshot.speech!.id
  f.voice.receive({ type: 'speech-done', stream: id })
  await vi.advanceTimersByTimeAsync(6000)
  expect(f.sent.some(x => x.type === 'followup')).toBe(false)
  f.playback()
  expect(f.sent).toContainEqual({ type: 'followup', id })
  f.voice.receive({ type: 'followup-ended', id })
  expect(f.tidied()).toBe(true)
  expect(f.chat.snapshot.notice).toBe('')
  expect(f.sent).toContainEqual({ type: 'followup-reset', id })
  f.voice.receive({ type: 'followup-ended', id })
  await f.voiceTurn()
  expect(f.sessions).toEqual([1, 1])
})

test('accepted direct follow-up shares backend context; stale ended cannot tidy newer run', async () => {
  const f = fixture()
  f.active()
  await f.voiceTurn(); await f.complete(); const id = f.playback()
  await f.voiceTurn(id)
  expect(f.sessions).toEqual([1, 1])
  f.voice.receive({ type: 'followup-ended', id })
  await vi.advanceTimersByTimeAsync(30000)
  expect(f.chat.snapshot.busy).toBe(true)
  expect(f.tidied()).toBe(false)
  await f.complete(); const next = f.playback()
  expect(next).not.toBe(id)
  expect(f.sent).toContainEqual({ type: 'followup', id: next })
})

test.each(['stop', 'mute', 'off', 'disconnect', 'ready', 'error'] as const)('%s rejects late follow-up events and never restores capture', async action => {
  const f = fixture()
  f.active()
  await f.voiceTurn(); await f.complete(); const id = f.playback()
  expect(f.sent).toContainEqual({ type: 'followup', id })
  if (action === 'off') f.voice.mode(false)
  else if (action === 'disconnect') f.voice.disconnected()
  else if (action === 'ready' || action === 'error') f.voice.receive({ type: action })
  else f.voice[action]()
  await f.voiceTurn(id)
  f.voice.receive({ type: 'followup-ended', id })
  expect(f.sessions).toEqual([1])
  expect(f.voice.snapshot.activation).toBe(false)
})

test('text inactivity starts at successful completion, tidies at 60s and keeps context', async () => {
  const f = fixture()
  void f.chat.submit('typed')
  await vi.advanceTimersByTimeAsync(120000)
  expect(f.chat.snapshot.busy).toBe(true)
  await f.complete()
  await vi.advanceTimersByTimeAsync(59999)
  expect(f.tidied()).toBe(false)
  await vi.advanceTimersByTimeAsync(1)
  expect(f.tidied()).toBe(true)
  void f.chat.submit('next typed')
  await vi.advanceTimersByTimeAsync(0)
  expect(f.tidied()).toBe(false)
  expect(f.sessions).toEqual([1, 1])
  expect(f.sent.some(x => x.type === 'speech-begin' || x.type === 'followup')).toBe(false)
})

test('only New conversation starts a fresh backend session, however long the pause', async () => {
  const f = fixture()
  void f.chat.submit('typed'); await vi.advanceTimersByTimeAsync(0); await f.complete()
  await vi.advanceTimersByTimeAsync(10 * 60_000)
  void f.chat.submit('follow-up'); await vi.advanceTimersByTimeAsync(0); await f.complete()
  await f.chat.newConversation()
  void f.chat.submit('fresh'); await vi.advanceTimersByTimeAsync(0)
  expect(f.sessions).toEqual([1, 1, 2])
})

test('active text draft owns conversation, pauses expiry and clearing draft restarts full 60s', async () => {
  const f = fixture()
  void f.chat.submit('typed'); await vi.advanceTimersByTimeAsync(0); await f.complete()
  await vi.advanceTimersByTimeAsync(59000)
  f.voice.textActivity(true)
  await vi.advanceTimersByTimeAsync(120000)
  expect(f.tidied()).toBe(false)
  f.voice.textActivity(false)
  await vi.advanceTimersByTimeAsync(59999)
  expect(f.tidied()).toBe(false)
  await vi.advanceTimersByTimeAsync(1)
  expect(f.tidied()).toBe(true)
})

test('typing takes follow-up ownership without erasing draft or accepting stale capture', async () => {
  const f = fixture()
  f.active()
  await f.voiceTurn(); await f.complete(); const id = f.playback()
  f.voice.textActivity(true)
  f.voice.receive({ type: 'followup-ended', id })
  await f.voiceTurn(id)
  await vi.advanceTimersByTimeAsync(120000)
  expect(f.sessions).toEqual([1])
  expect(f.tidied()).toBe(false)
  f.voice.textActivity(false)
  await vi.advanceTimersByTimeAsync(60000)
  expect(f.tidied()).toBe(true)
})

test('PTT ownership pauses old text timer; a new voice reply keeps context without hands-free listening', async () => {
  const f = fixture()
  void f.chat.submit('typed'); await vi.advanceTimersByTimeAsync(0); await f.complete()
  await vi.advanceTimersByTimeAsync(59000)
  f.voice.hold(true)
  await vi.advanceTimersByTimeAsync(60000)
  expect(f.tidied()).toBe(false)
  await f.voiceTurn(); await f.complete(); f.playback()
  expect(f.sessions).toEqual([1, 1])
  expect(f.sent.some(x => x.type === 'followup')).toBe(false)
  await vi.advanceTimersByTimeAsync(5000)
  expect(f.tidied()).toBe(true)
})

test.each(['mute', 'off', 'error'] as const)('voice %s uses a silent five-second tidy, never unmute capture', async action => {
  const f = fixture()
  await f.voiceTurn()
  if (action === 'off') f.voice.mode(false)
  else if (action === 'mute') f.voice.mute()
  else f.voice.receive({ type: 'error' })
  await f.complete()
  if (action === 'mute') f.voice.mute()
  await vi.advanceTimersByTimeAsync(4999)
  expect(f.tidied()).toBe(false)
  await vi.advanceTimersByTimeAsync(1)
  expect(f.tidied()).toBe(true)
  expect(f.sent.some(x => x.type === 'followup')).toBe(false)
})

test('new conversation and newer run invalidate old text deadline', async () => {
  const f = fixture()
  void f.chat.submit('typed'); await vi.advanceTimersByTimeAsync(0); await f.complete()
  await vi.advanceTimersByTimeAsync(59000)
  await f.chat.newConversation()
  void f.chat.submit('newer'); await vi.advanceTimersByTimeAsync(0)
  await vi.advanceTimersByTimeAsync(5000)
  expect(f.chat.snapshot.busy).toBe(true)
  await f.complete()
  await vi.advanceTimersByTimeAsync(59999)
  expect(f.tidied()).toBe(false)
  expect(f.sessions).toEqual([1, 2])
})

test('native hotkey listening takes ownership before a queued old follow-up expiry', async () => {
  const f = fixture()
  f.active()
  await f.voiceTurn(); await f.complete(); const id = f.playback()
  f.voice.receive({ type: 'state', state: 'listening' })
  f.voice.receive({ type: 'followup-ended', id })
  expect(f.tidied()).toBe(false)
  f.voice.receive({ type: 'state', state: 'idle', followup: id })
  expect(f.voice.snapshot.state).toBe('listening')
})

test('unexpected ready during generation disarms speech and future capture', async () => {
  const f = fixture()
  f.active()
  await f.voiceTurn()
  f.voice.receive({ type: 'ready' })
  await f.complete()
  f.playback()
  expect(f.sent.some(x => x.type === 'followup')).toBe(false)
  expect(f.voice.snapshot.enabled).toBe(false)
})

test('empty silent reply never authorizes capture and tidies conservatively', async () => {
  const f = fixture()
  f.active()
  await f.voiceTurn()
  const speech = { ...f.chat.snapshot.speech!, text: '', phase: 'complete' as const }
  f.chat.snapshot = { ...f.chat.snapshot, speech, busy: false }
  f.voice.chatChanged(f.chat.snapshot)
  f.voice.receive({ type: 'speech-done', stream: speech.id })
  expect(f.sent.some(x => x.type === 'followup')).toBe(false)
  expect(f.voice.snapshot.activation).toBe(false)
  await vi.advanceTimersByTimeAsync(5000)
  expect(f.tidied()).toBe(true)
})

test.each(['capturing', 'verifying'] as const)('push-to-talk can take over an Active follow-up while %s; stale follow-up cannot submit', async state => {
  const f = fixture()
  f.active()
  await f.voiceTurn(); await f.complete(); const id = f.playback()
  f.voice.receive({ type: 'state', state, followup: id })
  expect(f.voice.snapshot.followupActive).toBe(true)
  f.voice.hold(true)
  expect(f.sent.at(-1)).toEqual({ type: 'start' })
  expect(f.voice.snapshot.followupActive).toBe(false)
  await f.voiceTurn(id)
  expect(f.sessions).toEqual([1])
})

test('credited but zero-sample synthesis never reopens direct or wake listening', async () => {
  const f = fixture()
  f.active()
  await f.voiceTurn(); await f.complete()
  const stream = f.chat.snapshot.speech!.id
  f.voice.receive({ type: 'speech-ack', stream, seq: 0 })
  f.voice.receive({ type: 'speech-done', stream, played: false })
  expect(f.sent.some(x => x.type === 'followup')).toBe(false)
  expect(f.voice.snapshot.activation).toBe(false)
})
