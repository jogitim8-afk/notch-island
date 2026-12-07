const { contextBridge, ipcRenderer, webUtils } = require('electron');

// Only these messages can reach the pages, and the pages can only send these.
const INCOMING = ['state', 'audio', 'interrupted', 'caption', 'turn-complete', 'end-after-playback', 'nowplaying',
  'toast', 'settings', 'wake', 'preview-audio', 'cover', 'stats', 'windows', 'pins', 'clipboard', 'shelf',
  'reminders', 'reminder-due', 'dock-hidden', 'open-start', 'lvl', 'agents'];
const OUTGOING = ['mouse', 'mic', 'media', 'seek', 'toggle', 'stop', 'open-settings', 'quit',
  'setup:done', 'win:close', 'win:minimize', 'open-key-page',
  'dock:hover', 'dock:focus', 'sys', 'launch', 'launch-pin', 'pin:toggle', 'power',
  'clip:copy', 'clip:pin', 'clip:remove', 'clip:clear',
  'shelf:add', 'shelf:remove', 'shelf:clear', 'shelf:open', 'shelf:drag', 'phone:stop',
  'reminder:done', 'reminder:snooze', 'show-desktop', 'open-uri', 'thumbs:hide'];
const INVOKE = ['settings:get', 'settings:set', 'key:status', 'key:save', 'key:check', 'voice:preview',
  'apps:list', 'pins:list', 'clip:list', 'shelf:list', 'phone:start', 'reminders:list', 'reminder:add',
  'lyrics', 'weather', 'state:get', 'win:thumbs', 'thumbs:show', 'dev', 'agents:list'];

contextBridge.exposeInMainWorld('island', {
  send: (ch, data) => OUTGOING.includes(ch) && ipcRenderer.send(ch, data),
  invoke: (ch, data) => (INVOKE.includes(ch) ? ipcRenderer.invoke(ch, data) : Promise.reject(new Error('blocked'))),
  on: (ch, fn) => INCOMING.includes(ch) && ipcRenderer.on(ch, (_e, data) => fn(data)),
  // Dropped files only expose their real path through this.
  pathOf: (file) => webUtils.getPathForFile(file),
});
