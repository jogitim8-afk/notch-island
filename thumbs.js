// Live window previews, the way Windows' own taskbar draws them: DWM thumbnails painted straight into
// our taskbar window. They work for minimized windows too, which screen capture can't see.
// Windows only allows this from the process that owns the destination window, so it lives in main.
let api = null;
try {
  const koffi = require('koffi');
  const dwm = koffi.load('dwmapi.dll');
  const RECT = koffi.struct('RECT', { left: 'int', top: 'int', right: 'int', bottom: 'int' });
  koffi.struct('DWM_THUMBNAIL_PROPERTIES', {
    dwFlags: 'uint32', rcDestination: RECT, rcSource: RECT, opacity: 'uint8', fVisible: 'int', fSourceClientAreaOnly: 'int',
  });
  koffi.struct('THUMB_SIZE', { cx: 'int', cy: 'int' });
  api = {
    register: dwm.func('long __stdcall DwmRegisterThumbnail(intptr dest, intptr src, _Out_ intptr *thumb)'),
    unregister: dwm.func('long __stdcall DwmUnregisterThumbnail(intptr thumb)'),
    update: dwm.func('long __stdcall DwmUpdateThumbnailProperties(intptr thumb, const DWM_THUMBNAIL_PROPERTIES *props)'),
    size: dwm.func('long __stdcall DwmQueryThumbnailSourceSize(intptr thumb, _Out_ THUMB_SIZE *size)'),
  };
} catch {}

const DEST = 0x1, OPACITY = 0x4, VISIBLE = 0x8, CLIENT_ONLY = 0x10;
let live = [];

/** Fit each source window inside its box (keeping its shape) and paint it into `win`. Returns how many worked. */
function show(win, items) {
  hide();
  if (!api || !win || win.isDestroyed()) return 0;
  const buf = win.getNativeWindowHandle();
  const dest = buf.length >= 8 ? Number(buf.readBigUInt64LE(0)) : buf.readUInt32LE(0);
  const scale = require('electron').screen.getDisplayMatching(win.getBounds()).scaleFactor;
  for (const it of items) {
    const out = [0];
    if (api.register(dest, it.hwnd, out) !== 0 || !out[0]) continue;
    const thumb = out[0];
    live.push(thumb);
    const sz = {};
    let { x, y, w, h } = it;
    if (api.size(thumb, sz) === 0 && sz.cx > 0 && sz.cy > 0) {
      const k = Math.min(w / sz.cx, h / sz.cy);
      const fw = sz.cx * k, fh = sz.cy * k;
      x += (w - fw) / 2; y += (h - fh) / 2; w = fw; h = fh;
    }
    const r = (v) => Math.round(v * scale);
    api.update(thumb, {
      dwFlags: DEST | OPACITY | VISIBLE | CLIENT_ONLY,
      rcDestination: { left: r(x), top: r(y), right: r(x + w), bottom: r(y + h) },
      rcSource: { left: 0, top: 0, right: 0, bottom: 0 },
      opacity: 255, fVisible: 1, fSourceClientAreaOnly: 0,
    });
  }
  return live.length;
}

function hide() {
  if (api) for (const t of live) api.unregister(t);
  live = [];
}

module.exports = { available: () => !!api, show, hide };
