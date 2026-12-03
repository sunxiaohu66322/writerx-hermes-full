// Bridge for the opening overlay (opening.html): startup stages and the reveal
// request come in, "finished" goes out. It carries no account data and reaches
// only the opening's own IPC channels; the main process accepts them from the
// overlay's own page and nothing else.
const { contextBridge, ipcRenderer } = require('electron')

/** Subscribe to one channel; returns the unsubscribe function. */
function on(channel, callback) {
  if (typeof callback !== 'function') return () => {}
  const listener = (_event, payload) => callback(payload)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

contextBridge.exposeInMainWorld('openingHost', {
  /** Current startup stage: { stage, detail, startedAt, phase }. */
  status: () => ipcRenderer.invoke('opening:status'),
  /** Live startup-stage updates. */
  onStage: callback => on('opening:stage', callback),
  /** The surface underneath is ready: { target } is where the mark lands, or null. */
  onReveal: callback => on('opening:reveal', callback),
  /** The reveal has played; the overlay can be removed. */
  finished: () => ipcRenderer.send('opening:finished'),
  /** Keep the OS window controls on the scene's palette. */
  setTitleBarOverlay: overlay => ipcRenderer.invoke('opening:titlebar-overlay', overlay),
})
