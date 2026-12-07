// The island's and taskbar's features: system state, apps + icons, clipboard history, file shelf
// (with send-to-phone), reminders, lyrics and weather.
const { app, clipboard, ClipboardItem, nativeImage, shell, Notification } = require('electron');
const { spawn, execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
// Jonny's own program, compared by real path: a test copy runs electron.exe through a folder link.
const realCache = new Map();
const real = (p) => { if (!realCache.has(p)) { let r; try { r = fs.realpathSync.native(p); } catch { r = String(p); } realCache.set(p, r.toLowerCase()); } return realCache.get(p); };
const SELF = real(process.execPath);
const http = require('http');
const os = require('os');
const path = require('path');
const QRCode = require('qrcode');

/**
 * ctx: { helper(script, args, onLine) -> process, dataDir, broadcast(channel, data), settings(), saveSettings(patch), toast({text, kind}) }
 */
module.exports = function createFeatures(ctx) {
  const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(path.join(ctx.dataDir, f), 'utf8')); } catch { return d; } };
  const writeJson = (f, v) => { fs.mkdirSync(ctx.dataDir, { recursive: true }); fs.writeFileSync(path.join(ctx.dataDir, f), JSON.stringify(v)); };

  // ---------- System helper ----------
  let sysProc = null, quitting = false;
  const state = { cover: 0, stats: null, windows: [], active: 0 };

  function startSystem() {
    const s = ctx.settings();
    sysProc = ctx.helper('system.ps1', ['-OriginalBarState', String(s.winBarState ?? -1)], (line) => {
      let m; try { m = JSON.parse(line); } catch { return; }
      if (m.t === 'hello') {
        // Remember Windows' own taskbar setting the first time, before we ever change it.
        if (ctx.settings().winBarState == null && m.taskbarVisible && !(m.barState & 1)) ctx.saveSettings({ winBarState: m.barState });
        applyTaskbar();
      } else if (m.t === 'fg') { state.cover = m.cover; ctx.broadcast('cover', m.cover); }
      else if (m.t === 'clip') readClipboard().catch(() => {});
      else if (m.t === 'lvl') ctx.level?.(m.v);
      else if (m.t === 'windows') { state.windows = m.list; state.active = m.active; publishWindows(); }
      else if (m.t === 'stats') {
        if (m.brightness === -2) m.brightness = state.stats?.brightness ?? null; // only read now and then (slow)
        state.stats = m; ctx.broadcast('stats', m); ctx.onStats?.(m);
      }
    });
    sysProc.keepOnQuit = true; // never killed: on quit it restores Windows' taskbar and exits on its own
    sysProc.on('exit', () => { if (!quitting) setTimeout(startSystem, 500); }); // it also puts the taskbar back as it exits
  }
  const sys = (cmd) => sysProc?.stdin.write(JSON.stringify(cmd) + '\n');
  function applyTaskbar() {
    const s = ctx.settings();
    sys({ cmd: 'taskbar', hide: !!(s.dock && s.hideWinTaskbar) });
  }
  function stopSystem() { quitting = true; sys({ cmd: 'taskbar', hide: false }); }

  // ---------- Icons ----------
  // Asked from the Windows Shell (icons.ps1), exactly as Explorer shows them. Keys are shell paths:
  // a file, or shell:AppsFolder\<AppID> for anything in Start. Found icons are kept on disk between runs.
  const iconMem = new Map(Object.entries(readJson('icons.json', {})));
  const iconWait = new Map(); // key -> promise while a lookup runs
  let iconSaveTimer;
  function icons(keys) {
    keys = [...new Set(keys.filter(Boolean))];
    const need = keys.filter((k) => !iconMem.has(k) && !iconWait.has(k));
    if (need.length) {
      const run = new Promise((resolve) => {
        const p = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'icons.ps1')], { windowsHide: true });
        const got = new Map();
        require('readline').createInterface({ input: p.stdout }).on('line', (l) => {
          try { const m = JSON.parse(l.replace(/^﻿/, '')); got.set(m.key, m.png ? `data:image/png;base64,${m.png}` : null); } catch {}
        });
        p.on('close', () => resolve(got));
        p.on('error', () => resolve(got));
        p.stdin.end(need.join('\n') + '\n');
      }).then((got) => {
        for (const k of need) { iconMem.set(k, got.get(k) ?? null); iconWait.delete(k); }
        clearTimeout(iconSaveTimer);
        iconSaveTimer = setTimeout(() => writeJson('icons.json', Object.fromEntries([...iconMem].filter(([, v]) => v))), 2000);
      });
      for (const k of need) iconWait.set(k, run);
    }
    return Promise.all(keys.map((k) => iconWait.get(k))).then(() => (k) => iconMem.get(k) ?? null);
  }
  const iconFor = async (key) => (await icons([key]))(key);
  const appKey = (id) => id && 'shell:AppsFolder\\' + id;

  // ---------- Apps (Start menu) ----------
  let apps = [], pinsWin = [], appsReady = null;
  function loadApps() {
    appsReady ??= new Promise((resolve) => {
      execFile('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'apps.ps1')],
        { windowsHide: true, maxBuffer: 1 << 25 }, async (err, out) => {
          let j = { apps: [], pins: [] };
          try { j = JSON.parse(out); } catch {}
          const list = [].concat(j.apps || []).filter((a) => a?.id);
          const get = await icons(list.map((a) => appKey(a.id)));
          apps = list.map((a) => ({ name: a.name, id: a.id, icon: get(appKey(a.id)) }));
          apps.sort((a, b) => a.name.localeCompare(b.name));
          pinsWin = [].concat(j.pins || []).map((p) => {
            let target = '';
            try { target = shell.readShortcutLink(p.lnk).target || ''; } catch {}
            return { name: p.name, lnk: p.lnk, target };
          });
          resolve();
        });
    });
    return appsReady;
  }
  const launchApp = (id) => spawn('explorer.exe', [`shell:AppsFolder\\${id}`], { detached: true, stdio: 'ignore' }).unref();

  // Pins: the user's own list once they change it, Windows' taskbar pins until then.
  async function pinned() {
    await loadApps();
    const own = ctx.settings().pins;
    const list = own ?? pinsWin.map((p) => ({ name: p.name, lnk: p.lnk, target: p.target }));
    const match = (p) => apps.find((a) => (p.id && a.id === p.id) || a.name.toLowerCase() === p.name.toLowerCase());
    const get = await icons(list.map((p) => (match(p) ? null : p.lnk || p.target)));
    return list.map((p) => ({ ...p, icon: match(p)?.icon ?? get(p.lnk || p.target) }));
  }

  async function publishWindows() {
    await loadApps();
    // Jonny's island and taskbar are windows too; only its settings window ("Jonny") belongs on the bar.
    const own = (w) => w.exe && real(w.exe) === SELF && w.title !== 'Jonny';
    const shown = state.windows.filter((w) => !own(w));
    const get = await icons(shown.map((w) => (/ApplicationFrameHost\.exe$/i.test(w.exe) ? null : w.exe)));
    const list = shown.map((w) => {
      let icon = null, name = path.basename(w.exe || '', '.exe');
      if (/ApplicationFrameHost\.exe$/i.test(w.exe) || !w.exe) {
        // Store apps all run inside ApplicationFrameHost: match by window title instead.
        const a = apps.find((x) => w.title === x.name || w.title.endsWith(`- ${x.name}`) || w.title.endsWith(`‎- ${x.name}`));
        if (a) { icon = a.icon; name = a.name; }
      } else {
        icon = get(w.exe);
        // Prefer the Start menu's name, then the program's own description, then its file name.
        const flat = (t) => (t || '').toLowerCase().replace(/[^a-z0-9]/g, '');
        if (/(^|\\)explorer\.exe$/i.test(w.exe)) w.desc = 'File Explorer';
        const d = flat(w.desc);
        const a = apps.find((x) => flat(x.name) === d || flat(x.name) === flat(name))
          // "Windows Terminal Host" -> "Terminal": the longest Start name inside the description
          ?? apps.filter((x) => flat(x.name).length >= 5 && d.includes(flat(x.name))).sort((x, y) => y.name.length - x.name.length)[0];
        name = a?.name || (w.desc && w.desc.length <= 40 ? w.desc : name);
      }
      return { ...w, icon, app: name, active: w.hwnd === state.active };
    });
    ctx.broadcast('windows', list);
  }

  // ---------- Clipboard history ----------
  let clips = readJson('clipboard.json', []);
  let lastClip = '';
  const saveClips = () => writeJson('clipboard.json', clips);
  // Called when the system helper sees Windows' clipboard change counter move.
  async function readClipboard() {
    if (!ctx.settings().clipboard) return;
    let item = null;
    if (await clipboard.has('image/png')) {
      const [entry] = await clipboard.read();
      const img = nativeImage.createFromBuffer(Buffer.from(await (await entry.getType('image/png')).arrayBuffer()));
      if (img.isEmpty()) return;
      const small = img.getSize().width > 480 ? img.resize({ width: 480 }) : img;
      const data = small.toDataURL();
      item = { kind: 'image', data, key: crypto.createHash('sha1').update(data).digest('hex') };
    } else {
      const text = await clipboard.readText();
      if (text && text.trim()) item = { kind: /^https?:\/\/\S+$/.test(text.trim()) ? 'link' : 'text', text: text.slice(0, 20000), key: crypto.createHash('sha1').update(text).digest('hex') };
    }
    if (!item || item.key === lastClip) return;
    lastClip = item.key;
    const existing = clips.find((c) => c.key === item.key);
    clips = clips.filter((c) => c.key !== item.key);
    clips.unshift({ ...item, id: existing?.id ?? crypto.randomUUID(), pinned: existing?.pinned ?? false, at: Date.now() });
    // Keep every pinned item, plus the newest 60 others (at most 15 pictures).
    let images = 0;
    clips = clips.filter((c, i) => c.pinned || (i < 60 && (c.kind !== 'image' || ++images <= 15)));
    saveClips();
    ctx.broadcast('clipboard', clips);
  }
  const clipOps = {
    list: () => clips,
    copy(id) {
      const c = clips.find((x) => x.id === id); if (!c) return;
      if (c.kind === 'image') clipboard.write([new ClipboardItem({ 'image/png': new Blob([nativeImage.createFromDataURL(c.data).toPNG()], { type: 'image/png' }) })]).catch(() => {});
      else clipboard.writeText(c.text).catch(() => {});
      ctx.toast({ text: 'Copied', kind: 'copy' });
    },
    pin(id) { const c = clips.find((x) => x.id === id); if (c) { c.pinned = !c.pinned; saveClips(); ctx.broadcast('clipboard', clips); } },
    remove(id) { clips = clips.filter((x) => x.id !== id); saveClips(); ctx.broadcast('clipboard', clips); },
    clear() { clips = clips.filter((x) => x.pinned); saveClips(); ctx.broadcast('clipboard', clips); },
  };

  // ---------- File shelf ----------
  let shelf = readJson('shelf.json', []).filter((f) => fs.existsSync(f.path));
  async function publishShelf() {
    writeJson('shelf.json', shelf.map(({ icon, ...f }) => f));
    ctx.broadcast('shelf', await Promise.all(shelf.map(async (f) => ({ ...f, icon: await iconFor(f.path) }))));
  }
  const shelfOps = {
    async list() { return Promise.all(shelf.map(async (f) => ({ ...f, icon: await iconFor(f.path) }))); },
    add(paths) {
      for (const p of [].concat(paths)) {
        if (typeof p !== 'string' || !fs.existsSync(p) || shelf.some((f) => f.path === p)) continue;
        const st = fs.statSync(p);
        shelf.push({ id: crypto.randomUUID(), path: p, name: path.basename(p), size: st.isDirectory() ? null : st.size, dir: st.isDirectory() });
      }
      publishShelf();
    },
    remove(id) { shelf = shelf.filter((f) => f.id !== id); publishShelf(); },
    clear() { shelf = []; publishShelf(); },
    open(id) { const f = shelf.find((x) => x.id === id); if (f) shell.showItemInFolder(f.path); },
    async drag(webContents, ids) {
      const files = shelf.filter((f) => ids.includes(f.id)).map((f) => f.path);
      if (!files.length) return;
      const icon = (await app.getFileIcon(files[0], { size: 'normal' }).catch(() => null)) ?? nativeImage.createEmpty();
      webContents.startDrag({ file: files[0], files, icon });
    },
  };

  // Send to phone: a tiny page on this PC, at a random address with a random key, only while the code is up.
  let phone = null;
  function lanAddress() {
    for (const list of Object.values(os.networkInterfaces())) {
      for (const n of list || []) if (n.family === 'IPv4' && !n.internal && !/^169\.254/.test(n.address)) return n.address;
    }
    return null;
  }
  async function phoneStart() {
    phoneStop();
    const ip = lanAddress();
    if (!ip) return { ok: false, error: 'Not connected to a network.' };
    const key = crypto.randomBytes(16).toString('hex');
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://x');
      if (u.searchParams.get('k') !== key) { res.writeHead(404); return res.end(); }
      if (u.pathname === '/f') {
        const f = shelf.find((x) => x.id === u.searchParams.get('id'));
        if (!f || f.dir) { res.writeHead(404); return res.end(); }
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': fs.statSync(f.path).size,
          'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(f.name)}` });
        return fs.createReadStream(f.path).pipe(res);
      }
      const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
      const rows = shelf.filter((f) => !f.dir).map((f) =>
        `<a href="/f?k=${key}&id=${f.id}" download="${esc(f.name)}"><span>${esc(f.name)}</span><small>${fmtSize(f.size)}</small></a>`).join('') || '<p>The shelf is empty.</p>';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>From your PC</title>
<style>body{margin:0;font:16px -apple-system,system-ui,sans-serif;background:#000;color:#fff;padding:24px}h1{font-size:22px;margin:8px 0 18px}
a{display:flex;justify-content:space-between;gap:12px;padding:16px;margin-bottom:10px;border-radius:14px;background:#1c1c1e;color:#fff;text-decoration:none}
small{color:#8e8e93;white-space:nowrap}span{overflow:hidden;text-overflow:ellipsis}</style><h1>Files from your PC</h1>${rows}`);
    });
    await new Promise((r) => server.listen(0, '0.0.0.0', r));
    const url = `http://${ip}:${server.address().port}/?k=${key}`;
    const timer = setTimeout(phoneStop, 10 * 60_000); // closes by itself after 10 minutes
    phone = { server, timer };
    return { ok: true, url, qr: await QRCode.toDataURL(url, { margin: 1, width: 360, color: { dark: '#000000', light: '#ffffff' } }) };
  }
  function phoneStop() { if (phone) { clearTimeout(phone.timer); phone.server.close(); phone = null; } }
  const fmtSize = (n) => (n == null ? '' : n < 1024 ? `${n} B` : n < 1 << 20 ? `${(n / 1024).toFixed(0)} KB` : n < 1 << 30 ? `${(n / (1 << 20)).toFixed(1)} MB` : `${(n / (1 << 30)).toFixed(1)} GB`);

  // ---------- Reminders (saved, so they survive a restart) ----------
  let reminders = readJson('reminders.json', []);
  const timers = new Map();
  const saveReminders = () => { writeJson('reminders.json', reminders); ctx.broadcast('reminders', reminders); };
  function schedule(r) {
    clearTimeout(timers.get(r.id));
    const ms = r.at - Date.now();
    // setTimeout tops out around 24 days; long ones get rescheduled on the next start.
    if (ms < 2 ** 31 - 1) timers.set(r.id, setTimeout(() => fire(r.id), Math.max(0, ms)));
  }
  function fire(id) {
    const r = reminders.find((x) => x.id === id); if (!r) return;
    r.due = true; saveReminders();
    new Notification({ title: 'Jonny', body: r.text, silent: true }).show();
    ctx.broadcast('reminder-due', r);
  }
  const reminderOps = {
    list: () => reminders,
    add(text, at) {
      const r = { id: crypto.randomUUID(), text: String(text).slice(0, 200), at: Number(at), due: false };
      reminders.push(r); reminders.sort((a, b) => a.at - b.at); saveReminders(); schedule(r);
      return r;
    },
    done(id) { clearTimeout(timers.get(id)); reminders = reminders.filter((x) => x.id !== id); saveReminders(); },
    snooze(id, minutes = 10) { const r = reminders.find((x) => x.id === id); if (r) { r.at = Date.now() + minutes * 60_000; r.due = false; saveReminders(); schedule(r); } },
  };
  reminders.forEach(schedule);

  // ---------- Lyrics (LRCLIB, free; only fetched when you open them) ----------
  const lyricsCache = new Map();
  async function lyrics({ title, artist, duration }) {
    const key = `${title}|${artist}`;
    if (lyricsCache.has(key)) return lyricsCache.get(key);
    const q = new URLSearchParams({ track_name: title, artist_name: artist });
    if (duration) q.set('duration', Math.round(duration));
    let out = { ok: false };
    try {
      let r = await fetch(`https://lrclib.net/api/get?${q}`, { headers: { 'User-Agent': 'notch-island (personal project)' } });
      if (r.status === 404) {
        q.delete('duration');
        const s = await (await fetch(`https://lrclib.net/api/search?${q}`, { headers: { 'User-Agent': 'notch-island (personal project)' } })).json();
        r = null; out = parseLyrics(s?.find((x) => x.syncedLyrics) ?? s?.[0]);
      } else if (r.ok) out = parseLyrics(await r.json());
    } catch {}
    lyricsCache.set(key, out);
    return out;
  }
  function parseLyrics(j) {
    if (!j) return { ok: false };
    if (j.syncedLyrics) {
      const lines = j.syncedLyrics.split('\n').map((l) => /^\[(\d+):(\d+(?:\.\d+)?)\]\s?(.*)$/.exec(l)).filter(Boolean)
        .map((m) => ({ t: +m[1] * 60 + +m[2], text: m[3] }));
      return { ok: true, synced: true, lines };
    }
    if (j.plainLyrics) return { ok: true, synced: false, lines: j.plainLyrics.split('\n').map((text) => ({ t: 0, text })) };
    return { ok: false };
  }

  // ---------- Weather (Open-Meteo, free, no key; uses the city you type in Settings) ----------
  let weatherCache = null;
  async function weather() {
    const city = (ctx.settings().weatherCity || '').trim();
    if (!city) return { ok: false, reason: 'city' };
    if (weatherCache && weatherCache.city === city && Date.now() - weatherCache.at < 15 * 60_000) return weatherCache.data;
    try {
      const g = await (await fetch(`https://geocoding-api.open-meteo.com/v1/search?count=1&name=${encodeURIComponent(city)}`)).json();
      const p = g.results?.[0];
      if (!p) return { ok: false, reason: 'notfound' };
      const w = await (await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${p.latitude}&longitude=${p.longitude}&current=temperature_2m,weather_code,is_day&daily=temperature_2m_max,temperature_2m_min&timezone=auto&forecast_days=1`)).json();
      const data = { ok: true, place: p.name, temp: Math.round(w.current.temperature_2m), code: w.current.weather_code, day: !!w.current.is_day,
        hi: Math.round(w.daily.temperature_2m_max[0]), lo: Math.round(w.daily.temperature_2m_min[0]) };
      weatherCache = { city, at: Date.now(), data };
      return data;
    } catch { return { ok: false, reason: 'offline' }; }
  }

  return {
    state, sys, startSystem, stopSystem, applyTaskbar,
    loadApps, apps: () => apps, pinned, launchApp,
    clipOps,
    shelfOps, phoneStart, phoneStop,
    reminderOps, lyrics, weather,
  };
};
