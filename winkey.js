// The Windows key opens Jonny's Start instead of Windows' own.
// A low-level keyboard hook watches for the Windows key pressed and released on its own. Just before
// it's released we slip in an unused key (0xE8), which is how PowerToys and AutoHotkey stop Windows'
// Start from opening. Win+anything (Win+D, Win+E, Win+Shift+S…) is never touched.
// The hook runs on Electron's main thread, which already pumps the Windows messages it needs.
let hook = 0, proc = null, api = null;

function start(shouldTake, onPress) {
  if (hook) return true;
  try {
    const koffi = require('koffi');
    const user32 = koffi.load('user32.dll');
    const kernel32 = koffi.load('kernel32.dll');
    koffi.struct('KBDLLHOOKSTRUCT', { vkCode: 'uint32', scanCode: 'uint32', flags: 'uint32', time: 'uint32', dwExtraInfo: 'uintptr' });
    const HookProc = koffi.proto('intptr __stdcall JonnyHookProc(int code, uintptr wParam, void *lParam)');
    api = {
      koffi,
      set: user32.func('intptr __stdcall SetWindowsHookExW(int id, JonnyHookProc *fn, intptr mod, uint32 thread)'),
      next: user32.func('intptr __stdcall CallNextHookEx(intptr hook, int code, uintptr wParam, void *lParam)'),
      unhook: user32.func('bool __stdcall UnhookWindowsHookEx(intptr hook)'),
      key: user32.func('void __stdcall keybd_event(uint8 vk, uint8 scan, uint32 flags, uintptr extra)'),
      mod: kernel32.func('intptr __stdcall GetModuleHandleW(str16 name)'),
      HookProc,
    };
  } catch { api = null; return false; }

  const WM_KEYDOWN = 0x100, WM_KEYUP = 0x101, WM_SYSKEYDOWN = 0x104, WM_SYSKEYUP = 0x105, INJECTED = 0x10;
  let winDown = false, combo = false;
  proc = api.koffi.register((code, wParam, lParam) => {
    try {
      if (code >= 0) {
        const k = api.koffi.decode(lParam, 'KBDLLHOOKSTRUCT');
        const down = wParam === WM_KEYDOWN || wParam === WM_SYSKEYDOWN;
        const up = wParam === WM_KEYUP || wParam === WM_SYSKEYUP;
        if (!(k.flags & INJECTED)) {
          if (k.vkCode === 0x5b || k.vkCode === 0x5c) {
            if (down && !winDown) { winDown = true; combo = false; }
            if (up) {
              winDown = false;
              if (!combo && shouldTake()) {
                api.key(0xe8, 0, 0, 0); api.key(0xe8, 0, 2, 0); // cancel Windows' Start
                setImmediate(onPress);
              }
            }
          } else if (winDown && down) combo = true;
        }
      }
    } catch {}
    return api.next(0, code, wParam, lParam);
  }, api.koffi.pointer(api.HookProc));
  hook = api.set(13 /* WH_KEYBOARD_LL */, proc, api.mod(null), 0);
  if (!hook) { api.koffi.unregister(proc); proc = null; return false; }
  return true;
}

function stop() {
  if (hook) api.unhook(hook);
  if (proc) api.koffi.unregister(proc);
  hook = 0; proc = null;
}

// Bring one of our windows to the front with keyboard focus. Windows normally refuses this to apps you
// didn't just click; joining the current foreground window's input queue for a moment is the usual way in.
let fg = null;
function foreground(win) {
  try {
    if (!fg) {
      const koffi = require('koffi');
      const user32 = koffi.load('user32.dll'), kernel32 = koffi.load('kernel32.dll');
      fg = {
        get: user32.func('intptr __stdcall GetForegroundWindow()'),
        thread: user32.func('uint32 __stdcall GetWindowThreadProcessId(intptr h, void *pid)'),
        me: kernel32.func('uint32 __stdcall GetCurrentThreadId()'),
        attach: user32.func('bool __stdcall AttachThreadInput(uint32 a, uint32 b, bool on)'),
        set: user32.func('bool __stdcall SetForegroundWindow(intptr h)'),
        top: user32.func('bool __stdcall BringWindowToTop(intptr h)'),
      };
    }
    const buf = win.getNativeWindowHandle();
    const h = buf.length >= 8 ? Number(buf.readBigUInt64LE(0)) : buf.readUInt32LE(0);
    const cur = fg.get();
    if (cur === h) return true;
    const a = fg.me(), b = cur ? fg.thread(cur, null) : 0;
    if (b && b !== a) fg.attach(a, b, true);
    fg.top(h); const ok = fg.set(h);
    if (b && b !== a) fg.attach(a, b, false);
    win.focus();
    return ok;
  } catch { win.focus(); return false; }
}

// Is the pointer free, not locked inside a window? Games lock it (or keep snapping it to the centre,
// so it never rests on the screen edge); normal apps leave it alone.
let cur = null;
function cursorFree() {
  try {
    if (!cur) {
      const koffi = require('koffi');
      const user32 = koffi.load('user32.dll');
      koffi.struct('JRECT', { left: 'int', top: 'int', right: 'int', bottom: 'int' });
      cur = {
        clip: user32.func('bool __stdcall GetClipCursor(_Out_ JRECT *r)'),
        metric: user32.func('int __stdcall GetSystemMetrics(int i)'),
      };
    }
    const r = {};
    if (!cur.clip(r)) return true;
    const vx = cur.metric(76), vy = cur.metric(77), vw = cur.metric(78), vh = cur.metric(79);
    return r.left <= vx && r.top <= vy && r.right >= vx + vw && r.bottom >= vy + vh;
  } catch { return false; }
}

module.exports = { start, stop, running: () => !!hook, foreground, cursorFree };
