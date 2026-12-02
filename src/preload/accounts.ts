import { contextBridge, ipcRenderer } from 'electron'
import type { ConnectedAccountsApi } from '../shared/connected-accounts'

const api: ConnectedAccountsApi = {
  accounts: () => ipcRenderer.invoke('accounts:accounts'),
  connectGoogle: input => ipcRenderer.invoke('accounts:connectGoogle', input),
  connectICloud: input => ipcRenderer.invoke('accounts:connectICloud', input),
  disconnect: provider => ipcRenderer.invoke('accounts:disconnect', provider),
  calendars: provider => ipcRenderer.invoke('accounts:calendars', provider),
  events: (provider, calendar) => ipcRenderer.invoke('accounts:events', provider, calendar),
  createEvent: (provider, event) => ipcRenderer.invoke('accounts:createEvent', provider, event),
  eventDecision: (id, choice) => ipcRenderer.send('accounts:event-decision', id, choice),
  onEventReview: callback => {
    const listener = (_event: Electron.IpcRendererEvent, review: Parameters<typeof callback>[0]) => callback(review)
    ipcRenderer.on('accounts:event-review', listener)
    return () => ipcRenderer.removeListener('accounts:event-review', listener)
  },
  searchMail: (provider, subject) => ipcRenderer.invoke('accounts:searchMail', provider, subject),
  readMail: (provider, id) => ipcRenderer.invoke('accounts:readMail', provider, id),
  openSetup: provider => ipcRenderer.invoke('accounts:openSetup', provider),
}

contextBridge.exposeInMainWorld('connectedAccounts', api)
