import { app, BrowserWindow, dialog, globalShortcut, ipcMain, Menu, nativeImage, powerMonitor, screen, session, Tray } from 'electron'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { dragPosition } from './window-position'
import { previewState } from './preview-state'
import { chatHit, validGeometry, type ChatHitGeometry } from './chat-hit'
import { canChangeBackend, computeTrayMenuItems, trayMenuKey, type TrayMenuAction, type TrayMenuSnapshot } from './tray-menu'
import { ChatController, type ConnectedTurn } from './chat-controller'
import { HermesClient } from './hermes-client'
import { hermesSettings } from './hermes-settings'
import { OpenAiClient } from './openai-client'
import { AntigravityClient } from './antigravity-client'
import { CliClient } from './cli-client'
import { loadConfig, personaMessage, personalityPrompt, prepareBackendChange, type BackendSelection, type OrbConfig } from './orb-config'
import { SidecarClient } from './sidecar-client'
import { VoiceController } from './voice-controller'
import { trustedControl, canApproveHotkey } from './approval-controls'
import type { ChatSnapshot } from '../shared/chat'
import { validVoiceMode } from '../shared/voice'
import { ReminderInbox, type Reminder } from './reminders'
import { migrateLegacyData } from './legacy-data'
import { BackgroundWatch } from './background-tasks'
import { randomUUID } from 'node:crypto'
import { ConnectedAccountsWindow } from './connected-accounts/window'
import { ACCOUNTS_INSTRUCTIONS, startAccountMcp, type AccountGrant, type AccountMcpConfig, type EventProposal } from './connected-accounts/mcp'
import { AccountError } from './connected-accounts/model'

const WIDTH = 320, HEIGHT = 400
const gallery = process.argv.includes('--gallery')
const uiPreview = !app.isPackaged && process.env.ORB_UI_PREVIEW === '1'
const mock = !app.isPackaged && (process.argv.includes('--mock-hermes') || uiPreview)
let chat: ChatController
let config: OrbConfig | undefined
let configError = ''
let voice: VoiceController | undefined
let sidecar: SidecarClient | undefined
let approvalShortcut = false
let win: BrowserWindow | null = null
let tray: Tray | null = null
let connectedAccounts: ConnectedAccountsWindow | undefined
let accountAccess: { config: OrbConfig; grant: AccountGrant; expiry: ReturnType<typeof setTimeout> } | undefined
let accountTurn: AbortController | undefined
let accountConsent: AbortController | undefined
const ACCOUNT_NOTICE = 'Account access is ready for your next typed or spoken request.'
const CONNECTED_HARNESSES = { antigravity: 'Antigravity', 'claude-code': 'Claude Code', codex: 'Codex' }
let lastTrayMenuKey = ''
let locked = false, ignore = true, moving = false, holding = false
let chromeVisible = false, chromeHoverCandidate = false, lastCursor = { x: -1, y: -1 }
let hitGeometry: ChatHitGeometry | undefined
let pointerStart = { x: 0, y: 0 }, windowStart = { x: 0, y: 0 }
let reminders: Reminder[] = []
let reminderInbox: ReminderInbox | undefined
let background: BackgroundWatch | undefined
type BackendClient = ConstructorParameters<typeof ChatController>[0] & { dispose?: () => void }
let activeClient: BackendClient | undefined
const hasOutput = (s: ChatSnapshot) => !!(s.user || s.answer || s.notice || s.approval || voice?.snapshot.notice || reminders.length)

if (uiPreview) app.setPath('userData', join(process.cwd(), '.cache/ui-preview-userdata'))
if (!app.requestSingleInstanceLock()) app.quit()
else {
  app.on('second-instance', () => { win?.show(); win?.focus() })
  app.whenReady().then(create)
  app.on('window-all-closed', () => { /* tray owns lifetime */ })
}

interface SavedPositions { lastDisplay?: string; [display: string]: { x: number, y: number } | string | undefined }
function positions(): SavedPositions {
  try { return JSON.parse(readFileSync(join(app.getPath('userData'), 'positions.json'), 'utf8')) }
  catch { return {} }
}
function safePosition() {
  const all = positions()
  const display = screen.getAllDisplays().find(d => String(d.id) === all.lastDisplay) ?? screen.getPrimaryDisplay()
  const saved = all[String(display.id)] as {x:number,y:number} | undefined
  const work = display.workArea
  const x = saved?.x ?? work.x + work.width - WIDTH - 24
  const y = saved?.y ?? work.y + work.height - HEIGHT - 24
  return { x: Math.max(work.x, Math.min(work.x + work.width - WIDTH, x)), y: Math.max(work.y, Math.min(work.y + work.height - HEIGHT, y)) }
}
function savePosition() {
  if (!win || gallery) return
  const display = screen.getDisplayMatching(win.getBounds())
  const values = positions(), [x, y] = win.getPosition()
  values[String(display.id)] = { x, y }
  values.lastDisplay = String(display.id)
  writeFileSync(join(app.getPath('userData'), 'positions.json'), JSON.stringify(values))
}
function icon() {
  const pixels = Buffer.alloc(16 * 16 * 4)
  for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) {
    const r = Math.hypot(x - 7.5, y - 7.5), i = (y * 16 + x) * 4
    pixels[i] = 63; pixels[i + 1] = 246; pixels[i + 2] = 234
    pixels[i + 3] = r < 6.7 ? Math.round(255 * (.25 + .75 * Math.exp(-r * r / 13))) : 0
  }
  return nativeImage.createFromBitmap(pixels, { width: 16, height: 16 })
}
function chatClient(config: OrbConfig, accounts?: AccountMcpConfig): BackendClient {
  const harness = config.harness
  if (harness.type === 'openai') {
    let key = ''
    if (harness.apiKeyEnv) key = process.env[harness.apiKeyEnv] ?? ''
    else if (harness.apiKeyFile) key = readFileSync(harness.apiKeyFile, 'utf8').trim()
    return new OpenAiClient(harness.endpoint, harness.model, key, harness.sendPersonality ? personalityPrompt(config) : '')
  }
  if (harness.type !== 'hermes') {
    const workspace = accounts ? join(app.getPath('userData'), `connected-${harness.type}-workspace`) : harness.workspace
      ? resolve(app.getAppPath(), harness.workspace)
      : join(app.getPath('userData'), `${harness.type}-workspace`)
    mkdirSync(workspace, { recursive: true })
    const personality = harness.sendPersonality ? personalityPrompt(config) : ''
    const localNow = accounts ? new Intl.DateTimeFormat(undefined, { dateStyle: 'full', timeStyle: 'long' }).format(new Date()) : ''
    const system = accounts ? [ACCOUNTS_INSTRUCTIONS, `The user's local time is ${localNow} (${Intl.DateTimeFormat().resolvedOptions().timeZone}).`, personality].filter(Boolean).join('\n\n') : personality
    return harness.type === 'antigravity'
      ? new AntigravityClient({ ...harness, workspace, system, ...(accounts ? { accounts, mode: 'default' as const } : {}) })
      : new CliClient({ ...harness, workspace, system, ...(accounts ? { accounts } : {}) })
  }
  // Hermes owns the personality (its profile's SOUL.md); Orb only relays.
  const settings = hermesSettings(harness)
  return new HermesClient(settings.endpoint, settings.key, fetch, false)
}
function create() {
  if (!uiPreview) try { migrateLegacyData(app.getPath('appData'), app.getPath('userData')) } catch { /* best effort; enrollment can be redone */ }
  let client: BackendClient
  try {
    config = loadConfig(app.getAppPath())
    client = mock ? new HermesClient('http://127.0.0.1:18642', 'orb-mock-only', fetch, true) : chatClient(config)
  } catch (error) {
    configError = error instanceof Error && error.message.startsWith('orb.config') ? error.message : 'AI backend credentials unavailable. Check orb.config.json.'
    client = mock ? new HermesClient('http://127.0.0.1:18642', 'orb-mock-only', fetch, true)
      : { async start() { throw new Error(configError) }, async *events() {}, async stop() {} }
  }
  chat = new ChatController(client, snapshot => {
    voice?.chatChanged(snapshot)
    publishChat(snapshot)
    if (snapshot.approval && !snapshot.approval.pending) { win?.show(); win?.focus() }
  })
  if (configError) chat.warn(configError)
  chat.onProgress = origin => voice?.progress(origin)
  chat.openConnectedTurn = signal => {
    const authorized = accountAccess
    accountTurn?.abort()
    accountTurn = undefined
    if (!authorized) return
    clearAccountAccess()
    return startConnectedTurn(authorized, signal)
  }
  chat.progressNotice = personaMessage(config, 'stillWorking')
  activateBackend(client)
  if (!gallery && !uiPreview) {
    voice = new VoiceController(chat, message => sidecar?.send(message), () => {
      if (!voice?.snapshot.enabled || voice.snapshot.muted || ['transcribing', 'speaking', 'error'].includes(voice.snapshot.state)) holding = false
      publishChat()
    })
    sidecar = new SidecarClient(join(app.getAppPath(), 'sidecar'), message => {
      if (message.type === 'approval-hotkey') {
        if (approvalShortcut && canApproveHotkey(chat.snapshot.approval, !!win?.isVisible(), !!win?.isFocused(), locked, message.id)) void chat.respondApproval({ id: chat.snapshot.approval!.id, choice: 'once' })
      } else voice?.receive(message)
    }, () => voice?.disconnected(), mock && process.argv.includes('--voice-smoke'),
    join(app.getPath('userData'), 'voice-profiles', 'registered.json'),
    config && { wakePhrase: config.persona.wakePhrase, voice: config.persona.voice, fillers: config.persona.fillers, progress: config.persona.progress, speakerFilter: config.speakerFilter })
  }
  const { x, y } = safePosition()
  win = new BrowserWindow({
    width: gallery ? 1320 : WIDTH, height: gallery ? 1100 : HEIGHT, x, y,
    frame: false, transparent: !gallery, backgroundColor: gallery ? '#061114' : '#00000000',
    resizable: gallery, alwaysOnTop: !gallery, skipTaskbar: !gallery, show: false,
    webPreferences: { preload: join(import.meta.dirname, '../preload/index.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true }
  })
  if (!gallery) {
    win.setAlwaysOnTop(true, 'screen-saver')
    win.setIgnoreMouseEvents(true, { forward: true })
    // Some Windows compositors do not forward mousemove to an ignored transparent
    // window. Poll the actual screen cursor as a fallback so a real hover can enter.
    const hover = setInterval(() => {
      if (!win || !win.isVisible() || moving || holding) return
      const [wx, wy] = win.getPosition()
      const point = screen.getCursorScreenPoint()
      const candidate = chatHit(point, {x:wx,y:wy}, chat.snapshot.inputOpen, hasOutput(chat.snapshot), true, hitGeometry)
      const moved = point.x !== lastCursor.x || point.y !== lastCursor.y
      if (candidate && ((!chromeHoverCandidate) || (!chromeVisible && moved))) { chromeVisible = true; win.webContents.send('orb:reveal') }
      chromeHoverCandidate = candidate
      lastCursor = point
      const hit = currentHit(wx, wy)
      if (hit === !ignore) return
      ignore = !hit
      win.setIgnoreMouseEvents(ignore, {forward: true})
    }, 40)
    win.on('closed', () => clearInterval(hover))
  }
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (event, url) => {
    if (url !== win?.webContents.getURL()) event.preventDefault()
  })
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    const url = details.url
    const dev = process.env.ELECTRON_RENDERER_URL
    const allowed = url.startsWith('file:') || (dev && url.startsWith(dev + '/')) || url.startsWith('devtools:')
    callback({ cancel: !allowed })
  })
  const file = gallery ? 'gallery.html' : 'index.html'
  const state = !app.isPackaged && !gallery ? previewState(process.argv) : undefined
  if (process.env.ELECTRON_RENDERER_URL) win.loadURL(`${process.env.ELECTRON_RENDERER_URL}/${file}${state ? `?state=${state}` : ''}`)
  else win.loadFile(join(import.meta.dirname, `../renderer/${file}`), { query: state ? {state} : {} })
  win.once('ready-to-show', () => win?.show())
  win.webContents.on('did-finish-load', () => publishChat())
  win.on('focus', () => publishChat())
  win.on('blur', () => publishChat())
  win.on('moved', savePosition)
  win.on('show', () => { reminderInbox?.touch(); win?.webContents.send('orb:visible', !locked) })
  win.on('hide', () => { reminderInbox?.touch(); win?.webContents.send('orb:visible', false) })
  win.on('closed', () => { win = null; reminderInbox?.touch() })
  powerMonitor.on('lock-screen', () => { locked = true; const connected = !!accountTurn; clearAccountAccess(true); connectedAccounts?.close(); reminderInbox?.touch(); voice?.mode(false); if (connected || chat.snapshot.approval) void chat.stop(); win?.webContents.send('orb:visible', false) })
  powerMonitor.on('unlock-screen', () => { locked = false; reminderInbox?.touch(); win?.webContents.send('orb:visible', win?.isVisible() ?? false) })
  if (!gallery && !uiPreview) {
    tray = new Tray(icon())
    tray.setToolTip('Phantom Orbital Assistant')
    refreshTrayMenu({ ...chat.snapshot, voice: voice?.snapshot })
    tray.on('double-click', () => win?.isVisible() ? win.hide() : win?.show())
    // Hermes reminder scripts deliver here while Orb is visible, else they toast.
    reminderInbox = new ReminderInbox(join(app.getPath('userData'), 'reminders'), () => !!win?.isVisible() && !locked, notify)
    reminderInbox.start()
    const shortcut = globalShortcut.register('CommandOrControl+Shift+Space', toggleInput)
    if (!shortcut) {
      chat.warn('Ctrl+Shift+Space is unavailable globally (already reserved by another app/system). Click Text to chat.')
      win.webContents.on('before-input-event', (event, input) => {
        if (input.type === 'keyDown' && !input.isAutoRepeat && input.control && input.shift && !input.alt && !input.meta && input.code === 'Space') {
          event.preventDefault(); toggleInput()
        }
      })
    }
    // Registration itself checks reservation without injecting the chord.
    // Reserve only; authenticated physical down/up edges prevent OS autorepeat
    // from approving a second card. A held chord across restart is not armed.
    approvalShortcut = globalShortcut.register('Control+Alt+Y', () => {})
    if (!approvalShortcut) chat.warn('Ctrl+Alt+Y is reserved by another app/system. Use the approval buttons.')
    const muteShortcut = globalShortcut.register('Control+Alt+M', () => { if (!locked) voice?.mute() })
    if (voice) { voice.snapshot.hotkeyAvailable = shortcut; voice.snapshot.muteShortcutAvailable = muteShortcut }
    if (!muteShortcut) chat.warn('Ctrl+Alt+M is unavailable globally. Use Off instead.')
    void sidecar?.start().then(() => {
      sidecar?.send({ type: 'hotkey', enabled: shortcut })
      publishChat()
    }).catch(() => voice?.disconnected())
  }
}

function activateBackend(client: BackendClient) {
  activeClient?.dispose?.()
  activeClient = client
  background?.stop()
  background = undefined
  chat.onCompleted = undefined
  if (client instanceof HermesClient) {
    // Sub-agent results arrive later as a new Hermes turn; show them like a reminder.
    const watch = new BackgroundWatch(session => client.sessionMessages(session), text => {
      if (background === watch) notify({ id: randomUUID(), title: personaMessage(config, 'backgroundDone'), message: text.trim().slice(0, 2000), url: '' })
    }, () => chat.snapshot.busy)
    background = watch
    chat.onCompleted = ({ delegations }) => { if (client.lastSession) void watch.completed(client.lastSession, delegations) }
  }
}

function changeBackend(selection: BackendSelection) {
  const snapshot = { ...chat.snapshot, voice: voice?.snapshot }
  if (!config || locked || holding || !canChangeBackend(snapshot)) return
  clearAccountAccess(true)
  let client: BackendClient | undefined
  try {
    const { save, ...backend } = prepareBackendChange(app.getAppPath(), selection)
    const updated = { ...config, ...backend }
    client = chatClient(updated)
    save()
    config = updated
  } catch (error) {
    client?.dispose?.()
    const message = error instanceof Error && error.message.startsWith('orb.config') ? error.message : 'Could not change the backend. Check the backend settings and make sure Orbital can write orb.config.json.'
    void dialog.showMessageBox({ type: 'error', title: 'AI backend and model', message })
    return
  }
  activateBackend(client)
  voice?.stop(true, true)
  chat.replaceClient(client)
}

/** A reminder or background result: a card with a chime, shown even if the orb was hidden. */
function notify(reminder: Reminder) {
  reminders = [...reminders, reminder].slice(-5)
  if (win && !win.isVisible()) win.show()
  publishChat()
  win?.webContents.send('orb:reveal')
}

function publishChat(snapshot: ChatSnapshot = chat.snapshot) {
  if (!win || gallery) return
  const card = snapshot.approval
  sidecar?.send({ type: 'approval-hotkey', enabled: approvalShortcut, card: card && canApproveHotkey(card, win.isVisible(), win.isFocused(), locked, card.id) ? card.id : null })
  const notice = snapshot.notice || voice?.snapshot.notice || ''
  const expanded = snapshot.inputOpen || !!(snapshot.user || snapshot.answer || notice || snapshot.approval || reminders.length)
  const height = expanded ? 520 : HEIGHT
  if (win.getSize()[1] !== height) {
    win.setMinimumSize(WIDTH, HEIGHT)
    win.setMaximumSize(WIDTH, 520)
    win.setSize(WIDTH, height)
    const display = screen.getDisplayMatching(win.getBounds()), [x, y] = win.getPosition()
    win.setPosition(x, Math.max(display.workArea.y, Math.min(y, display.workArea.y + display.workArea.height - height)))
  }
  const payload: ChatSnapshot = { ...snapshot, notice, reminders, assistant: { name: config?.persona.name ?? 'Megan', wakePhrase: config?.persona.wakePhrase ?? 'Hey Megan', user: config?.user.name ?? 'You' }, voice: voice?.snapshot, approvalShortcutAvailable: approvalShortcut && !!voice?.snapshot.ready, synthetic: mock, syntheticAudio: mock && process.argv.includes('--voice-smoke') }
  refreshTrayMenu(payload)
  win.webContents.send('orb:chat', payload)
}

function stopRun() { holding = false; clearAccountAccess(true); voice?.stop(); void chat.stop() }
function newConversation() { holding = false; clearAccountAccess(true); voice?.stop(); void chat.newConversation() }
function recoverRun() { holding = false; voice?.mode(false); void chat.recover() }
function restartVoice() {
  if (!voice || voice.snapshot.ready) return
  voice.disconnected()
  void sidecar?.restart().then(() => {
    sidecar?.send({ type: 'hotkey', enabled: voice?.snapshot.hotkeyAvailable === true })
    publishChat()
  }).catch(() => chat.warn('Local voice restart failed or two-attempt limit reached. Check local setup; no cloud fallback.'))
}
function enrollVoice() {
  if (!voice) return
  if (win && !win.isVisible()) win.show()
  win?.webContents.send('orb:reveal')
  voice.enroll()
}
async function confirmEnrollVoice() {
  if (locked || !voice || voice.snapshot.enrolling) return
  const options: Electron.MessageBoxOptions = {
    type: 'question',
    buttons: ['Cancel', 'Enroll voice'],
    defaultId: 0,
    cancelId: 0,
    title: 'Enroll voice',
    message: 'Enroll my voice locally?',
    detail: 'Use only your own voice in a quiet room. Hold Ctrl+Shift+Space or Hold for each of six different short sentences (2–8 seconds); release between samples. The last two are checks. Audio is discarded; only an embedding/calibration profile is saved locally. Enrollment never goes to Megan. This convenience filter is not authentication and cannot measure impostor false acceptance.'
  }
  const { response } = win?.isVisible()
    ? await dialog.showMessageBox(win, options)
    : await dialog.showMessageBox(options)
  if (response === 1) enrollVoice()
}

function accountsWindow() {
  connectedAccounts ??= new ConnectedAccountsWindow(app.getPath('userData'), () => locked, () => {
    clearAccountAccess(true)
    if (chat.snapshot.notice === ACCOUNT_NOTICE) chat.warn('Account access ended because the connection changed.')
  })
  return connectedAccounts
}

function clearAccountAccess(cancelTurn = false) {
  if (accountAccess) clearTimeout(accountAccess.expiry)
  accountAccess = undefined
  if (cancelTurn) { accountConsent?.abort(); accountTurn?.abort() }
}

function accountBackend(current: OrbConfig) {
  const type = current.harness.type
  return type === 'antigravity' || type === 'claude-code' || type === 'codex' ? CONNECTED_HARNESSES[type] : undefined
}

async function authorizeAccountAccess() {
  if (locked || mock || !config || accountConsent || holding || !canChangeBackend({ ...chat.snapshot, voice: voice?.snapshot })) return
  if (accountAccess) { clearAccountAccess(); chat.warn('Account access cancelled.'); return }
  const selected = config
  const backend = accountBackend(selected)
  if (!backend) return
  const control = new AbortController()
  accountConsent = control
  try {
    const accounts = await accountsWindow().availableAccounts()
    if (control.signal.aborted || locked) return
    const choices = [
      { label: 'Cancel', mail: false, calendar: false },
      ...(accounts.some(account => account.calendar) ? [{ label: 'Calendars', mail: false, calendar: true }] : []),
      ...(accounts.some(account => account.mail) ? [{ label: 'Email', mail: true, calendar: false }] : []),
    ]
    if (choices.length === 1) { accountsWindow().show(); return }
    if (choices.length === 3) choices.push({ label: 'Email and calendars', mail: true, calendar: true })
    const options: Electron.MessageBoxOptions = { type: 'question', title: 'Use connected accounts', message: `Share account results with ${backend} for one request?`,
      detail: `Your next typed or spoken request can send selected message or calendar details from ${accounts.map(account => account.email).join(' and ')} to ${backend}. The provider may retain those details under your account's data settings. Access expires in two minutes. Event creation requires a separate confirmation.`,
      buttons: choices.map(choice => choice.label), defaultId: 0, cancelId: 0, noLink: true, signal: control.signal }
    const { response } = win?.isVisible() ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options)
    if (response === 0 || !choices[response] || control.signal.aborted || locked || selected !== config || !canChangeBackend({ ...chat.snapshot, voice: voice?.snapshot })) return
    const { mail, calendar } = choices[response]
    const expiry = setTimeout(() => {
      clearAccountAccess()
      chat.warn('Account access expired. Use the tray menu to enable it for another request.')
    }, 120_000)
    expiry.unref?.()
    accountAccess = { config: selected, grant: { accounts, mail, calendar }, expiry }
    win?.show()
    chat.warn(ACCOUNT_NOTICE)
    win?.webContents.send('orb:reveal')
  } catch {
    if (!control.signal.aborted) chat.warn('Open Email & Calendar to check your connected accounts.')
  } finally { accountConsent = undefined }
}

async function startConnectedTurn(authorized: NonNullable<typeof accountAccess>, signal: AbortSignal): Promise<ConnectedTurn> {
  if (locked || authorized.config !== config) throw new AccountError('Account access expired.')
  const control = new AbortController()
  accountTurn = control
  const deadline = AbortSignal.timeout(180_000)
  const lifetime = AbortSignal.any([signal, control.signal, deadline])
  let proposal: EventProposal | undefined
  const endpoint = await startAccountMcp(authorized.grant, accountsWindow().agentTools(), lifetime, value => {
    if (proposal) throw new AccountError('One event can be reviewed per request.')
    proposal = value
  }).catch(error => { if (accountTurn === control) accountTurn = undefined; throw error })
  let client: BackendClient
  try { client = chatClient(authorized.config, endpoint.config) }
  catch (error) { endpoint.close(); if (accountTurn === control) accountTurn = undefined; throw error }
  return {
    client: {
      start: text => client.start(text), stop: run => client.stop(run), status: client.status?.bind(client), approval: client.approval?.bind(client),
      async *events(run, signal) {
        for await (const event of client.events(run, signal)) {
          if (event.data.event === 'run.completed' && (!endpoint.ready() || deadline.aborted)) {
            yield { data: { event: 'run.failed', run_id: run, orb_notice: 'The backend did not connect to the email and calendar tools.' } }
          } else if (endpoint.ready() || !['message.delta', 'message.interim'].includes(String(event.data.event))) yield event
        }
      },
    },
    cancel: () => { proposal = undefined; control.abort() },
    finish: status => {
      endpoint.close()
      setImmediate(() => client.dispose?.())
      if (status === 'completed' && proposal && !control.signal.aborted && !deadline.aborted) {
        const event = proposal
        setImmediate(() => {
          const review = AbortSignal.any([control.signal, AbortSignal.timeout(120_000)])
          if (review.aborted || locked) { if (accountTurn === control) accountTurn = undefined; return }
          win?.show()
          void accountsWindow().reviewProposal(event, review, win ?? undefined).then(created => {
            if (!review.aborted) chat.warn(created ? 'Event created.' : 'Event cancelled.')
          }).catch(error => {
            if (!review.aborted) chat.warn(error instanceof AccountError ? error.message : 'Orbital could not confirm that the event was created. Check the target calendar.')
          }).finally(() => { if (accountTurn === control) accountTurn = undefined })
        })
      } else if (accountTurn === control) accountTurn = undefined
    },
  }
}

function handleTrayAction(action: TrayMenuAction) {
  if (action === 'toggle-visibility') { win?.isVisible() ? win.hide() : win?.show(); return }
  if (action === 'quit') { app.quit(); return }
  if (locked) return
  if (action === 'new-conversation') newConversation()
  else if (action === 'connected-accounts') accountsWindow().show()
  else if (action === 'use-accounts') void authorizeAccountAccess()
  else if (action === 'recover') recoverRun()
  else if (action === 'restart-voice') restartVoice()
  else if (action === 'enroll-voice') void confirmEnrollVoice()
  else if (action === 'cancel-enrollment') stopRun()
}
function refreshTrayMenu(snapshot: TrayMenuSnapshot) {
  if (!tray) return
  const backends = config && !mock ? { active: config.harness.type, options: config.backendOptions } : undefined
  const items = computeTrayMenuItems(snapshot, backends, !!accountAccess)
  const key = trayMenuKey(items)
  if (key === lastTrayMenuKey) return
  lastTrayMenuKey = key
  tray.setContextMenu(Menu.buildFromTemplate(items.map((item): Electron.MenuItemConstructorOptions => {
    if (item.type === 'separator') return { type: 'separator' }
    if (item.type === 'item') return { label: item.label.replace(/&/g, '&&'), enabled: item.enabled, click: () => handleTrayAction(item.id) }
    return {
      label: item.label, enabled: item.enabled,
      submenu: item.backends.map(backend => ({
        label: backend.label,
        submenu: backend.choices.map(choice => ({
          label: choice.label.replace(/&/g, '&&'), type: 'checkbox', checked: choice.checked, enabled: !choice.checked,
          click: () => { lastTrayMenuKey = ''; changeBackend(choice.selection); refreshTrayMenu({ ...chat.snapshot, voice: voice?.snapshot }) }
        }))
      }))
    }
  })))
}

function currentHit(x: number, y: number) {
  const s = chat.snapshot
  return chatHit(screen.getCursorScreenPoint(), { x, y }, s.inputOpen, hasOutput(s), chromeVisible, hitGeometry)
}
function toggleInput() {
  if (gallery || locked || !win) return
  chat.toggleInput()
  if (chat.snapshot.inputOpen) { win.show(); win.focus() }
}
app.on('will-quit', () => { clearAccountAccess(true); globalShortcut.unregisterAll(); reminderInbox?.stop(); background?.stop(); activeClient?.dispose?.(); connectedAccounts?.close() })
let quitting = false
app.on('before-quit', event => {
  if (!quitting && sidecar?.pid) {
    event.preventDefault()
    quitting = true
    void sidecar.close().finally(() => app.quit()).catch(() => {})
  }
})
// Only the trusted top-level orb renderer gets this text/run bridge.
for (const channel of ['submit', 'text-activity', 'stop', 'toggle-input', 'dismiss', 'voice-mode', 'voice-activation', 'mute', 'ptt', 'voice-preview', 'approval', 'new-conversation', 'reminder-dismiss'] as const) {
  ipcMain.on(`orb:${channel}`, (event, ...args: unknown[]) => {
    if (gallery || !trustedControl(event, win?.webContents, locked)) return
    if (channel === 'reminder-dismiss' && args.length === 1 && typeof args[0] === 'string') { reminders = reminders.filter(r => r.id !== args[0]); publishChat(); return }
    if (channel === 'approval' && args.length === 1) { void chat.respondApproval(args[0]); return }
    if (channel === 'voice-mode' && args.length === 1 && validVoiceMode(args[0])) { voice?.setMode(args[0]); return }
    if (channel === 'text-activity' && args.length === 1 && typeof args[0] === 'boolean') { holding = false; voice?.textActivity(args[0]); return }
    if (channel === 'submit' && args.length === 1) { holding = false; voice?.textActivity(false); void chat.submit(args[0]) }
    else if (channel === 'ptt' && args.length === 1 && typeof args[0] === 'boolean') {
      voice?.hold(args[0])
      holding = args[0] && !!voice?.snapshot.enabled && !voice.snapshot.muted && !chat.snapshot.busy
      if (holding) { ignore = false; win?.setIgnoreMouseEvents(false) }
    }
    else if (args.length === 0) {
      if (channel === 'stop') stopRun()
      if (channel === 'new-conversation') newConversation()
      if (channel === 'toggle-input') toggleInput()
      if (channel === 'dismiss') chat.dismiss()
      if (channel === 'voice-mode') voice?.cycleMode()
      if (channel === 'mute') voice?.mute()
      if (channel === 'voice-activation') voice?.setMode('active')
      if (channel === 'voice-preview' && voice?.snapshot.ready && !chat.snapshot.busy) {
        voice.mode(true)
        sidecar?.send({ type: 'speak', chunks: [personaMessage(config, 'voicePreview')] })
      }
    }
  })
}

ipcMain.on('orb:hit', (event, hit: unknown) => {
  if (event.sender !== win?.webContents || gallery || typeof hit !== 'boolean' || moving || holding) return
  // Forwarded renderer events are asynchronous hints, not cursor authority.
  // A queued inside hint after the cursor exits must never re-enable capture.
  const [wx, wy] = win.getPosition()
  const actualHit = currentHit(wx, wy)
  if (actualHit === !ignore) return
  ignore = !actualHit
  win.setIgnoreMouseEvents(ignore, { forward: true })
})
ipcMain.on('orb:chrome', (event, visible: unknown) => {
  if (event.sender !== win?.webContents || gallery || typeof visible !== 'boolean') return
  chromeVisible = visible
  const [wx, wy] = win.getPosition(), actualHit = currentHit(wx, wy)
  if (actualHit === !ignore) return
  ignore = !actualHit
  win.setIgnoreMouseEvents(ignore, { forward: true })
})
ipcMain.on('orb:geometry', (event, value: unknown) => {
  const current = win
  if (!trustedControl(event, current?.webContents, locked) || gallery || !validGeometry(value) || !current) return
  hitGeometry = value
  const [wx, wy] = current.getPosition(), actualHit = currentHit(wx, wy)
  if (actualHit === !ignore) return
  ignore = !actualHit
  current.setIgnoreMouseEvents(ignore, { forward: true })
})
ipcMain.on('orb:drag', (event, action: unknown, x: unknown, y: unknown) => {
  if (gallery || !win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) return
  // Ending a drag is always allowed so a lock mid-drag can't leave it stuck.
  if (action === 'end') { if (moving) { moving = false; savePosition() } return }
  if (!trustedControl(event, win.webContents, locked) || !Number.isFinite(x) || !Number.isFinite(y)) return
  if (action === 'start' && typeof x === 'number' && typeof y === 'number') {
    moving = true; pointerStart = { x, y }
    const [wx, wy] = win!.getPosition(); windowStart = { x: wx, y: wy }
    win!.setIgnoreMouseEvents(false)
  }
  else if (action === 'move' && moving && typeof x === 'number' && typeof y === 'number') {
    const { x: wx, y: wy } = dragPosition(windowStart, pointerStart, { x, y })
    win!.setPosition(wx, wy)
  }
})
ipcMain.on('orb:hide', event => { if (event.sender === win?.webContents) win.hide() })
