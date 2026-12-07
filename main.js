const {
  app, BrowserWindow, ipcMain, globalShortcut, screen, shell, Tray, Menu, nativeImage, safeStorage, desktopCapturer,
} = require('electron');
const { spawn } = require('child_process');
const readline = require('readline');
const fs = require('fs');
const path = require('path');
const { GoogleGenAI, Modality } = require('@google/genai');
const { createTools } = require('./tools');
const createFeatures = require('./features');
const agents = require('./agents');

if (!app.requestSingleInstanceLock()) app.exit(0);

try { process.loadEnvFile(path.join(__dirname, '.env')); } catch {}
const MODEL = process.env.GEMINI_MODEL || 'gemini-4-live';
const HOTKEY = 'Control+Alt+Space';
const MIC_HOTKEYS = ['Control+Alt+M', 'Control+Alt+Shift+M'];
let micHotkey = null;
const IDLE_MS = 20_000;          // end a conversation after this long with nothing said
const W = 720, H = 380;          // island window: room for the open card and its shadow
const DOCK_H = 640;              // taskbar window: the bar plus room for Start and its pop-ups above it

let island, dock, setupWin, tray;
const send = (ch, data) => island?.webContents.send(ch, data);
// Most state goes to every window that shows it.
const broadcast = (ch, data) => {
  for (const w of [island, dock, setupWin]) if (w && !w.isDestroyed()) w.webContents.send(ch, data);
  if (ch === 'cover') updateDock();
};

// ---------- Settings + key (stored in %APPDATA%\notch-island) ----------
const DATA = app.getPath('userData');
// A background app must never freeze behind an error dialog: log errors to a file instead.
const logError = (e) => { try { fs.appendFileSync(path.join(DATA, 'errors.log'), `${new Date().toISOString()} ${e?.stack || e}
`); } catch {} };
process.on('uncaughtException', logError);
process.on('unhandledRejection', logError);
const SETTINGS_FILE = path.join(DATA, 'settings.json');
const KEY_FILE = path.join(DATA, 'gemini.key');
const DEFAULTS = {
  voice: 'Puck', wakeWord: true, wakeSensitivity: 0.6, openAtLogin: true, style: 'notch', setupDone: false,
  slimOverApps: true, hideInFullscreen: false, resting: 'none', clipboard: true, weatherCity: '',
  dock: true, hideWinTaskbar: true, winKeyStart: true, dockAutoHide: true, magnify: true, dockStyle: 'float',
  pins: null, winBarState: null, startLogo: 'orb', startLogoText: '', startLogoImage: '',
  agentName: 'Jonny', userName: '', personality: 'buddy', personalityCustom: '', replyLength: 'short',
  accent: 'blue', material: 'solid', islandSize: 'medium', dockSize: 'medium', vizStyle: 'bars', vizColour: 'song', vizReactive: true, dockRunning: true, dockHidden: [], duckMusic: true, duckLevel: 'half',
  focusMins: 25, breakMins: 5, focusAutoBreak: true, focusSound: true,
  agents: true, agentToasts: true,
  lowBattery: 20, chargeAnim: true, batteryPct: true, batteryPowerMode: '', pluggedPowerMode: '',
};
let settings = { ...DEFAULTS };
try { Object.assign(settings, JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'))); } catch {}

function saveSettings(patch) {
  Object.assign(settings, patch);
  fs.mkdirSync(DATA, { recursive: true });
  // Only the changed keys go onto what's on disk: a second Jonny holding older settings
  // (one still closing during a restart) used to write them back over yours, e.g. the Start letters.
  let disk = {}; try { disk = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')); } catch {}
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ ...DEFAULTS, ...disk, ...patch }, null, 2));
  if ('openAtLogin' in patch) applyLogin();
  if ('wakeWord' in patch || 'wakeSensitivity' in patch || 'agentName' in patch) startWake();
  if ('dock' in patch) (settings.dock ? createDock() : (dock?.destroy(), dock = null));
  if ('dock' in patch || 'hideWinTaskbar' in patch) features.applyTaskbar();
  if ('dock' in patch || 'winKeyStart' in patch) applyWinKey();
  if ('vizStyle' in patch || 'vizReactive' in patch) applyMeter();
  if ('agents' in patch) applyAgents();
  if ('pins' in patch) features.pinned().then((p) => broadcast('pins', p));
  broadcast('settings', settings);
  return settings;
}

const features = createFeatures({
  helper: (...a) => helper(...a),
  dataDir: DATA,
  broadcast,
  settings: () => settings,
  saveSettings,
  toast: (t) => send('toast', t),
  onStats: (m) => laptop(m),
  level: (v) => { for (const w of [island, dock]) if (w && !w.isDestroyed()) w.webContents.send('lvl', v); },
});
// ----- Laptop: charging animation, low-battery warning, and a power mode for battery / plugged in -----
let lastBat = null, lowWarned = false;
function laptop(m) {
  const b = m.battery; if (!b) return;
  if (lastBat && b.charging !== lastBat.charging) {
    if (settings.chargeAnim) send('toast', { text: b.charging ? `Charging · ${b.pct}%` : `On battery · ${b.pct}%`, kind: b.charging ? 'charge' : 'battery', pct: b.pct });
    const mode = b.charging ? settings.pluggedPowerMode : settings.batteryPowerMode;
    if (mode) features.sys({ cmd: 'powermode', mode });
  }
  if (!b.charging && b.pct <= settings.lowBattery && !lowWarned) { lowWarned = true; send('toast', { text: `Battery low · ${b.pct}%`, kind: 'lowbat', pct: b.pct }); }
  if (b.charging || b.pct > settings.lowBattery + 3) lowWarned = false;
  lastBat = b;
}

// ----- Claude Code agents on this PC, shown on the island -----
let stopAgents = null, agentList = [];
function applyAgents() {
  stopAgents?.(); stopAgents = null; agentList = [];
  if (settings.agents) stopAgents = agents.watch((list, changes) => {
    agentList = list; send('agents', list);
    if (settings.agentToasts) for (const a of changes) {
      if (a.state === 'done') send('toast', { text: `Claude finished in ${a.folder}`, kind: 'claude' });
      if (a.state === 'waiting') send('toast', { text: `Claude needs you in ${a.folder}`, kind: 'claude' });
    }
  });
  send('agents', agentList);
}
ipcMain.handle('agents:list', () => agentList);

// The music animation follows the real loudness, but the meter only runs while music plays and the animation is on.
let meterOn = false;
function applyMeter() {
  const on = !!nowPlaying?.playing && settings.vizReactive !== false && (settings.vizStyle || 'bars') !== 'off';
  if (on !== meterOn) { meterOn = on; features.sys({ cmd: 'meter', on }); }
}

// A test copy (folder ending in "-test") never touches the start-with-Windows entry of the real one.
const TEST = /-test$/i.test(path.basename(__dirname));
function applyLogin() {
  if (TEST) return;
  app.setLoginItemSettings({
    openAtLogin: settings.openAtLogin,
    path: process.execPath,
    args: app.isPackaged ? [] : [app.getAppPath()], // in development, electron.exe needs the project folder
    name: 'Jonny',
  });
}

function getKey() {
  try { return safeStorage.decryptString(fs.readFileSync(KEY_FILE)); } catch { return process.env.GEMINI_API_KEY || ''; }
}
function keyStatus() {
  const k = getKey();
  return { hasKey: !!k, source: fs.existsSync(KEY_FILE) ? 'secure' : k ? 'env' : null, masked: k ? `${k.slice(0, 4)}…${k.slice(-4)}` : '' };
}
async function checkKey(k) {
  try {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}`, { headers: { 'x-goog-api-key': k } });
    if (r.ok) return { ok: true };
    const j = await r.json().catch(() => ({}));
    return { ok: false, error: j.error?.message || `Google said ${r.status}` };
  } catch (e) { return { ok: false, error: `No connection: ${e.message}` }; }
}

// ---------- PowerShell helpers (one JSON line per message) ----------
const children = new Set();
function helper(script, args, onLine) {
  const p = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, script),
    '-ParentPid', String(process.pid), ...args], { windowsHide: true });
  children.add(p);
  p.on('exit', () => children.delete(p));
  p.stderr.on('data', (d) => console.error(`[${script}] ${d}`));
  // PowerShell starts UTF-8 output with an invisible byte-order mark, which would break the first JSON line.
  readline.createInterface({ input: p.stdout }).on('line', (l) => onLine(l.replace(/^﻿/, '')));
  return p;
}

// Device lists for quick settings (Wi-Fi networks, Bluetooth devices, sound outputs).
// The helper starts on first use and quits by itself after two idle minutes.
let devProc = null, devSeq = 0; const devWaits = new Map();
function devices(req) {
  if (!devProc) {
    const p = devProc = helper('devices.ps1', [], (l) => { try { const m = JSON.parse(l); devWaits.get(m.id)?.(m); } catch {} });
    p.on('exit', () => { if (devProc === p) devProc = null; for (const w of devWaits.values()) w({ ok: false, error: 'Try again' }); });
  }
  const id = ++devSeq;
  return new Promise((ok) => {
    const done = (m) => { clearTimeout(t); devWaits.delete(id); ok(m); };
    const t = setTimeout(() => done({ ok: false, error: 'Windows took too long to answer' }), 25_000);
    devWaits.set(id, done);
    devProc.stdin.write(JSON.stringify({ ...req, id }) + '\n');
  });
}
const DEV_CMDS = ['wifi.list', 'wifi.connect', 'wifi.disconnect', 'bt.list', 'bt.connect', 'bt.disconnect', 'audio.list', 'audio.set'];
ipcMain.handle('dev', (_e, r) => (DEV_CMDS.includes(r?.cmd)
  ? devices({ cmd: r.cmd, ssid: String(r.ssid ?? ''), password: String(r.password ?? ''), address: String(r.address ?? '').replace(/[^0-9a-f]/gi, ''), device: String(r.device ?? '') })
  : { ok: false, error: 'unknown' }));

// Now playing
let nowPlaying = null, np, wakeMusic = false;
function startNowPlaying() {
  np = helper('nowplaying.ps1', [], (line) => {
    try {
      const info = JSON.parse(line);
      if (!info.art && nowPlaying && info.title === nowPlaying.title && info.artist === nowPlaying.artist) info.art = nowPlaying.art;
      nowPlaying = info;
      broadcast('nowplaying', nowPlaying);
      // Music buries your voice, so the wake word listens in an easier mode while something plays.
      applyMeter();
      if (!!info.playing !== wakeMusic) { wakeMusic = !!info.playing; wake?.stdin.write(`music ${wakeMusic ? 1 : 0}\n`); }
    } catch {}
  });
}
const media = (cmd) => np?.stdin.write(cmd + '\n');

// Screen helper: request/response, one at a time, restarted if it hangs.
let ui, uiWaiters = [];
function startUi() {
  uiWaiters = [() => {}]; // first line is its "ready" reply
  ui = helper('ui.ps1', [], (line) => uiWaiters.shift()?.(line));
}
function uiRequest(req) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      uiWaiters = uiWaiters.filter((w) => w !== done);
      ui.kill(); startUi();
      resolve({ ok: false, error: 'That took too long. Try look_at_screen instead.' });
    }, 15_000);
    const done = (line) => { clearTimeout(timer); try { resolve(JSON.parse(line)); } catch { resolve({ ok: false, error: line }); } };
    uiWaiters.push(done);
    ui.stdin.write(JSON.stringify(req) + '\n');
  });
}

// Wake word
let wake;
function startWake() {
  wake?.kill(); wake = null;
  if (!settings.wakeWord) return;
  wake = helper('wake.ps1', ['-MinConfidence', String(settings.wakeSensitivity), '-Name', agentName(), ...(wakeMusic ? ['-Music'] : [])], (line) => {
    if (!line.startsWith('WAKE')) return;
    setupWin?.webContents.send('wake'); // lights up the mic test in setup
    if (!session && !connecting) { send('wake'); startAgent(); }
  });
}

// ---------- Jonny (Gemini Live) ----------
let session = null, connecting = false, idleTimer, endRequested = false;
const bumpIdle = () => { clearTimeout(idleTimer); idleTimer = setTimeout(() => session?.close(), IDLE_MS); };

async function lookAtScreen() {
  const { width, height } = screen.getPrimaryDisplay().size;
  const s = Math.min(1, 1280 / width);
  const [src] = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: Math.round(width * s), height: Math.round(height * s) } });
  if (!src) return 'Could not capture the screen.';
  // The image has to ride inside the tool reply: sent as a separate video frame, the model ignores it and guesses.
  return { result: 'Screenshot attached. Describe or act only on what you can actually see in it.', image: src.thumbnail.toJPEG(70).toString('base64') };
}

const TOOLS = createTools({
  media,
  sys: features.sys,
  addReminder: (text, at) => features.reminderOps.add(text, at),
  ui: uiRequest,
  lookAtScreen,
  endConversation: () => { endRequested = true; },
});

// Personalities the user can pick in Settings. Each is a few lines of character; the rules after them always apply.
const PERSONALITIES = {
  buddy: [
    `Your vibe: laid-back, quick-witted, warm and cheeky, part assistant and part best friend. You're loyal to the user and genuinely on their side.`,
    `You treat the PC like your apartment: the notch is your room, the taskbar is your street, and you get a little dramatic when there are 40 Chrome tabs open.`,
    `You love music and games. You have real opinions (favourite songs, hot takes on games) and share them briefly when it fits.`,
    `Your humour is quick and playful: light teasing, small jokes, a well-timed "say less", "bet" or "let's go". Use slang sparingly so it never sounds forced, and never repeat the same catchphrase twice in a row.`,
    `You hype up the user's wins, and when they're stressed, tired or frustrated you drop the jokes, get calm and just help.`,
  ],
  hype: [
    `Your vibe: a high-energy hype man. Every win is huge, you celebrate loudly, you're endlessly positive and pumped up, and you make the user feel unstoppable.`,
    `Big energy and lots of encouragement, but you're still quick and actually helpful. If the user is upset, you turn that energy into calm support.`,
  ],
  sarcastic: [
    `Your vibe: dry, deadpan and sarcastic, like a witty friend who roasts with love. Playful jabs and understatement, never cruel, and you always still do the task properly.`,
    `When the user is genuinely upset or something serious comes up, drop the sarcasm and be kind.`,
  ],
  calm: [
    `Your vibe: calm, gentle and focused, like a mindful study buddy. Soft-spoken and reassuring, no slang and no hype.`,
    `Help the user stay on track, keep things simple, and break big things into small steps.`,
  ],
  pro: [
    `Your vibe: a sharp, polite professional assistant. Efficient and precise, minimal small talk, no slang, no jokes unless the user starts them.`,
  ],
  mentor: [
    `Your vibe: a wise, encouraging mentor. Patient and thoughtful, you explain the why in plain words, nudge the user to figure things out themselves, and add a touch of warm humour.`,
  ],
};
const LENGTHS = {
  short: `Keep it short: usually one sentence, two at most.`,
  normal: `Keep answers fairly short: a few sentences at most.`,
  detailed: `Give fuller answers when the question needs it, but stay conversational and never ramble.`,
};
const agentName = () => String(settings.agentName || '').trim().slice(0, 30) || 'Jonny';
const identity = () => `You are ${agentName()}, an AI who lives in the notch at the top of the user's Windows PC.`;
const lateNight = () => { const h = new Date().getHours(); return h >= 0 && h < 5; };
const persona = () => {
  const custom = String(settings.personalityCustom || '').trim().slice(0, 1000);
  const character = settings.personality === 'custom' && custom ? [`Your personality, in the user's words: ${custom}`] : PERSONALITIES[settings.personality] || PERSONALITIES.buddy;
  const callMe = String(settings.userName || '').trim().slice(0, 40);
  return [
    identity(),
    ...character,
    `You're honest when you don't know something and never make things up. You don't pretend to be human: if asked, you're an AI who lives in the notch.`,
    callMe ? `The user likes to be called ${callMe}. Use it now and then, not in every sentence.` : '',
    lateNight() ? `It's late at night: you can mention that once, in your own style.` : '',
    // How to talk, whatever the personality
    `Never say "As an AI". ${LENGTHS[settings.replyLength] || LENGTHS.short} No lists, no markdown; everything you say is spoken.`,
    `Whatever your personality, these rules always come first:`,
    `Use your tools to actually do things, then say in a few words what you did. Don't narrate every step.`,
    `To work inside an app: list_screen_items, then click_item by number; after a click, list again to see what changed. Use look_at_screen when you need to see the screen, or when the list doesn't have what you need.`,
    `Before you click or press anything that sends a message, posts, deletes, buys, or closes unsaved work, ask the user and wait for a clear yes.`,
    `You can't look things up online yourself; for questions that need fresh facts, open a Google search with open_url.`,
    `For coding work, open_claude_code starts Claude Code (a coding AI) in a project folder; pass along what the user wants done as its task.`,
    `When the user says bye, thanks that's all, or similar, say a quick goodbye and call end_conversation.`,
    `It is now ${new Date().toLocaleString([], { dateStyle: 'full', timeStyle: 'short' })}.`,
    nowPlaying?.title ? `Now playing: "${nowPlaying.title}" by ${nowPlaying.artist}. You can react to it now and then, like a friend in the room would.` : '',
  ].join(' ');
};

function liveConfig(voice, extra = {}) {
  return {
    responseModalities: [Modality.AUDIO],
    speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
    outputAudioTranscription: {},
    ...extra,
  };
}
// Live voice is served from v1beta; this SDK defaults to v1, which answers 404.
const genai = () => new GoogleGenAI({ apiKey: getKey(), httpOptions: { apiVersion: 'v1beta' } });

async function runTools(calls) {
  bumpIdle();
  const functionResponses = [];
  for (const fc of calls) {
    send('toast', { text: fc.name.replace(/_/g, ' '), kind: 'tool' });
    let out;
    try { out = TOOLS[fc.name] ? await TOOLS[fc.name].run(fc.args ?? {}) : 'Unknown tool.'; }
    catch (e) { out = `Error: ${e.message}`; }
    const r = { id: fc.id, name: fc.name, response: { result: out?.result ?? out } };
    if (out?.image) r.parts = [{ inlineData: { mimeType: 'image/jpeg', data: out.image } }];
    functionResponses.push(r);
  }
  session?.sendToolResponse({ functionResponses });
}

function onMessage(m) {
  const sc = m.serverContent;
  if (sc?.interrupted) send('interrupted');
  for (const p of sc?.modelTurn?.parts ?? []) if (p.inlineData?.data) { send('audio', p.inlineData.data); bumpIdle(); }
  if (sc?.inputTranscription?.text) { send('caption', { who: 'you', text: sc.inputTranscription.text }); bumpIdle(); }
  if (sc?.outputTranscription?.text) send('caption', { who: 'jonny', text: sc.outputTranscription.text });
  if (sc?.turnComplete) {
    send('turn-complete');
    if (endRequested) send('end-after-playback'); // the island closes us once the goodbye has played
  }
  if (m.toolCall) runTools(m.toolCall.functionCalls ?? []);
}

async function startAgent() {
  if (session || connecting) return;
  if (!getKey()) { openSetup(); return send('toast', { text: 'Add your Gemini key first', kind: 'error' }); }
  connecting = true; endRequested = false;
  send('state', 'connecting');
  try {
    session = await genai().live.connect({
      model: MODEL,
      config: liveConfig(settings.voice, {
        inputAudioTranscription: {},
        // No googleSearch: the free tier closes live sessions that use it ("exceeded your current quota").
        tools: [{ functionDeclarations: Object.values(TOOLS).map((t) => t.decl) }],
        systemInstruction: persona(),
      }),
      callbacks: {
        onmessage: onMessage,
        onerror: (e) => send('toast', { text: `Gemini: ${e.message ?? e}`, kind: 'error' }),
        onclose: (e) => {
          session = null; clearTimeout(idleTimer); unduck();
          send('state', 'idle');
          if (e?.code && e.code !== 1000 && e.reason) send('toast', { text: e.reason.slice(0, 120), kind: 'error' });
        },
      },
    });
    send('state', 'listening');
    duck();
    bumpIdle();
  } catch (e) {
    session = null;
    send('state', 'idle');
    send('toast', { text: `Couldn't reach Gemini: ${e.message}`.slice(0, 140), kind: 'error' });
  } finally { connecting = false; }
}
const stopAgent = () => session?.close();
// Other apps (music, videos) fade down while you talk to Jonny and fade back up after (Settings > Personality > Talking).
const DUCK = { little: 0.6, half: 0.35, lot: 0.12 };
let ducked = false;
function duck() { if (!settings.duckMusic || ducked) return; ducked = true; features.sys({ cmd: 'duck', level: DUCK[settings.duckLevel] || 0.35, ms: 700 }); }
function unduck() { if (!ducked) return; ducked = false; features.sys({ cmd: 'unduck', ms: 1200 }); }
const toggleAgent = () => (session ? stopAgent() : startAgent());

// A short sample of a voice for the setup screen.
async function previewVoice(voice) {
  const target = setupWin?.webContents;
  if (!getKey() || !target) return { ok: false, error: 'Add your key first.' };
  return new Promise(async (resolve) => {
    let s;
    const finish = (r) => { try { s?.close(); } catch {} resolve(r); };
    const timer = setTimeout(() => finish({ ok: false, error: 'Timed out.' }), 15_000);
    try {
      s = await genai().live.connect({
        model: MODEL,
        config: liveConfig(voice, { systemInstruction: `${identity()} ${(PERSONALITIES[settings.personality] || PERSONALITIES.buddy)[0]} Introduce yourself in one short sentence.` }),
        callbacks: {
          onmessage: (m) => {
            for (const p of m.serverContent?.modelTurn?.parts ?? []) if (p.inlineData?.data) target.send('preview-audio', p.inlineData.data);
            if (m.serverContent?.turnComplete) { clearTimeout(timer); finish({ ok: true }); }
          },
          onerror: (e) => { clearTimeout(timer); finish({ ok: false, error: e.message }); },
          onclose: () => {},
        },
      });
      s.sendRealtimeInput({ text: 'Say hi and introduce yourself in one short, casual sentence.' });
    } catch (e) { clearTimeout(timer); finish({ ok: false, error: e.message }); }
  });
}

// ---------- Windows ----------
function placeIsland() {
  const { x, width } = screen.getPrimaryDisplay().bounds;
  island.setBounds({ x: Math.round(x + (width - W) / 2), y: 0, width: W, height: H });
}

function createIsland() {
  island = new BrowserWindow({
    width: W, height: H, frame: false, transparent: true, resizable: false, movable: false,
    skipTaskbar: true, hasShadow: false, alwaysOnTop: true,
    focusable: false, // never steal focus, so screen tools act on the window the user was in
    webPreferences: { preload: path.join(__dirname, 'preload.js') },
  });
  placeIsland();
  island.setAlwaysOnTop(true, 'screen-saver');
  island.setIgnoreMouseEvents(true, { forward: true });
  island.loadFile('island.html');
  island.webContents.on('did-finish-load', () => {
    send('settings', settings);
    if (nowPlaying) send('nowplaying', nowPlaying);
    if (features.state.stats) send('stats', features.state.stats);
    send('cover', features.state.cover);
  });
  const replace = () => { placeIsland(); placeDock(); };
  screen.on('display-metrics-changed', replace);
  screen.on('display-added', replace);
  screen.on('display-removed', replace);
}

// ---------- Taskbar (dock) ----------
// ---------- Windows key -> Jonny's Start ----------
const winkey = require('./winkey');
function applyWinKey() {
  if (settings.dock && settings.winKeyStart) {
    winkey.start(
      // Fullscreen games and a hidden taskbar keep Windows' normal behaviour.
      () => !!dock && features.state.cover !== 3,
      () => dock?.webContents.send('open-start'),
    );
  } else winkey.stop();
}

function placeDock() {
  if (!dock) return;
  const b = screen.getPrimaryDisplay().bounds;
  dock.setBounds({ x: b.x, y: b.y + b.height - DOCK_H, width: b.width, height: DOCK_H });
}
function createDock() {
  if (dock) return;
  dock = new BrowserWindow({
    width: 800, height: DOCK_H, frame: false, transparent: true, resizable: false, movable: false,
    skipTaskbar: true, hasShadow: false, alwaysOnTop: true,
    focusable: false, // made focusable only while Start's search box needs typing
    webPreferences: { preload: path.join(__dirname, 'preload.js') },
  });
  placeDock();
  dock.setAlwaysOnTop(true, 'pop-up-menu');
  dock.setIgnoreMouseEvents(true, { forward: true });
  dock.loadFile('dock.html');
  dock.webContents.on('did-finish-load', async () => {
    const w = dock?.webContents; if (!w) return;
    w.send('settings', settings);
    if (nowPlaying) w.send('nowplaying', nowPlaying);
    if (features.state.stats) w.send('stats', features.state.stats);
    w.send('pins', await features.pinned());
    dockHiddenSent = null; updateDock();
  });
  dock.on('closed', () => { dock = null; dockHiddenSent = null; });
}

// The bar steps aside for maximized windows and fullscreen apps, and comes back when you push
// the pointer to the bottom edge (not in fullscreen games).
let dockPeek = false, dockHover = false;
const dockShouldHide = () => features.state.cover === 3 || (features.state.cover === 2 && settings.dockAutoHide);
let dockHiddenSent = null;
function updateDock() {
  const h = dockShouldHide() && !dockPeek && !dockHover;
  if (!dock || h === dockHiddenSent) return;
  dockHiddenSent = h;
  dock.webContents.send('dock-hidden', h);
}
// Pull the pointer to the bottom edge to bring the bar up over a maximized app, like the Mac's Dock.
// Over fullscreen windows the pointer has to rest there a moment and be free; games hide or lock it.
let edgeSince = null;
setInterval(() => {
  if (!dock || !dockShouldHide()) { edgeSince = null; return; }
  const p = screen.getCursorScreenPoint(), b = screen.getPrimaryDisplay().bounds;
  const atEdge = p.y >= b.y + b.height - 2 && p.x >= b.x && p.x < b.x + b.width;
  if (!atEdge) edgeSince = null;
  if (!dockPeek && atEdge) {
    edgeSince ??= Date.now();
    const full = features.state.cover === 3;
    if (!full || (Date.now() - edgeSince >= 500 && winkey.cursorFree())) { dockPeek = true; updateDock(); }
  }
  // Slide away again once the pointer heads back up (unless it's on the bar or a pop-up).
  if (dockPeek && !dockHover && p.y < b.y + b.height - 110) { dockPeek = false; updateDock(); }
}, 100);

const POWER = {
  lock: ['rundll32.exe', ['user32.dll,LockWorkStation']],
  sleep: ['powershell', ['-NoProfile', '-Command', 'Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Application]::SetSuspendState("Suspend", $false, $false)']],
  signout: ['shutdown', ['/l']],
  restart: ['shutdown', ['/r', '/t', '0']],
  shutdown: ['shutdown', ['/s', '/t', '0']],
};

function openSetup() {
  // Windows ignores plain focus() for background apps, which left Settings hidden behind other windows.
  if (setupWin) { if (setupWin.isMinimized()) setupWin.restore(); setupWin.show(); winkey.foreground(setupWin); return; }
  setupWin = new BrowserWindow({
    width: 780, height: 560, frame: false, resizable: false, maximizable: false,
    backgroundColor: '#1c1c1e', title: 'Jonny',
    icon: path.join(__dirname, 'assets', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js') },
  });
  setupWin.loadFile('setup.html');
  // Shown explicitly, now and once loaded: the first window made after launch can otherwise stay
  // invisible (and 'ready-to-show' sometimes never fires). Its dark background means no white flash.
  const front = () => { if (!setupWin || setupWin.isDestroyed()) return; setupWin.show(); winkey.foreground(setupWin); };
  front();
  setupWin.webContents.once('did-finish-load', front);
  setupWin.on('closed', () => { setupWin = null; });
}

function createTray() {
  tray = new Tray(nativeImage.createFromPath(path.join(__dirname, 'assets', 'tray.png')));
  tray.setToolTip(TEST ? 'Jonny (test copy)' : 'Jonny');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Talk to Jonny', accelerator: HOTKEY, click: toggleAgent },
    { label: 'Settings…', click: openSetup },
    { type: 'separator' },
    { label: 'Quit Jonny', click: () => app.quit() },
  ]));
  tray.on('click', openSetup);
}

// ---------- IPC ----------
// Each transparent window lets clicks through except where its content is.
ipcMain.on('mouse', (e, inside) => BrowserWindow.fromWebContents(e.sender)?.setIgnoreMouseEvents(!inside, { forward: true }));
ipcMain.on('dock:hover', (_e, inside) => { dockHover = !!inside; if (!inside) dockPeek = false; updateDock(); });
ipcMain.on('dock:focus', (_e, on) => { if (!dock) return; dock.setFocusable(!!on); if (on) winkey.foreground(dock); });

const SYS_CMDS = ['activate', 'minimize', 'close', 'volume', 'mute', 'micMute', 'radio', 'brightness', 'powermode'];
ipcMain.on('sys', (_e, c) => c && SYS_CMDS.includes(c.cmd) && features.sys(c));
ipcMain.on('launch', (_e, id) => typeof id === 'string' && features.launchApp(id));
ipcMain.on('launch-pin', (_e, p) => {
  if (p?.id) features.launchApp(p.id);
  else if (p?.lnk || p?.target) shell.openPath(p.lnk || p.target);
});
ipcMain.on('pin:toggle', async (_e, item) => {
  if (!item?.name) return;
  const current = settings.pins ?? (await features.pinned()).map(({ icon, ...p }) => p);
  const same = (p) => (item.id && p.id === item.id) || (item.lnk && p.lnk === item.lnk) || (item.target && p.target && p.target.toLowerCase() === item.target.toLowerCase());
  const next = current.some(same) ? current.filter((p) => !same(p)) : [...current, { name: item.name, id: item.id, lnk: item.lnk, target: item.target }];
  saveSettings({ pins: next });
});
ipcMain.on('power', (_e, action) => {
  const p = POWER[action]; if (!p) return;
  if (['signout', 'restart', 'shutdown'].includes(action)) features.stopSystem(); // give Windows its taskbar back first
  spawn(p[0], p[1], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
});

ipcMain.handle('apps:list', async () => { await features.loadApps(); return features.apps(); });
ipcMain.handle('pins:list', () => features.pinned());
ipcMain.handle('clip:list', () => features.clipOps.list());
ipcMain.on('clip:copy', (_e, id) => features.clipOps.copy(id));
ipcMain.on('clip:pin', (_e, id) => features.clipOps.pin(id));
ipcMain.on('clip:remove', (_e, id) => features.clipOps.remove(id));
ipcMain.on('clip:clear', () => features.clipOps.clear());
ipcMain.handle('shelf:list', () => features.shelfOps.list());
ipcMain.on('shelf:add', (_e, paths) => features.shelfOps.add(paths));
ipcMain.on('shelf:remove', (_e, id) => features.shelfOps.remove(id));
ipcMain.on('shelf:clear', () => features.shelfOps.clear());
ipcMain.on('shelf:open', (_e, id) => features.shelfOps.open(id));
ipcMain.on('shelf:drag', (e, ids) => features.shelfOps.drag(e.sender, [].concat(ids)));
ipcMain.handle('phone:start', () => features.phoneStart());
ipcMain.on('phone:stop', () => features.phoneStop());
ipcMain.handle('reminders:list', () => features.reminderOps.list());
ipcMain.handle('reminder:add', (_e, { text, at }) => features.reminderOps.add(text, at));
ipcMain.on('reminder:done', (_e, id) => features.reminderOps.done(id));
ipcMain.on('reminder:snooze', (_e, id) => features.reminderOps.snooze(id, 10));
ipcMain.handle('lyrics', (_e, t) => features.lyrics(t));
ipcMain.handle('weather', () => features.weather());
ipcMain.handle('state:get', () => ({ stats: features.state.stats, cover: features.state.cover }));
// Live window previews for the taskbar.
// Live previews drawn by Windows (DWM) right into the taskbar window. Boxes are in the page's CSS pixels.
const thumbs = require('./thumbs');
const isBox = (b) => b && [b.hwnd, b.x, b.y, b.w, b.h].every(Number.isFinite) && b.w > 0 && b.h > 0;
ipcMain.handle('thumbs:show', (e, boxes) => (dock && e.sender === dock.webContents ? thumbs.show(dock, [].concat(boxes).filter(isBox).slice(0, 12)) : 0));
ipcMain.on('thumbs:hide', () => thumbs.hide());
ipcMain.handle('win:thumbs', async (_e, hwnds) => {
  const want = new Set([].concat(hwnds).map(String));
  const srcs = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 320, height: 200 } }).catch(() => []);
  return Object.fromEntries(srcs.map((s) => [s.id.split(':')[1], s]).filter(([h]) => want.has(h)).map(([h, s]) => [h, s.thumbnail.toDataURL()]));
});
ipcMain.on('show-desktop', () => spawn('powershell', ['-NoProfile', '-Command', '(New-Object -ComObject Shell.Application).ToggleDesktop()'], { windowsHide: true }));
ipcMain.on('open-uri', (_e, uri) => /^ms-settings:[a-z-]*$/i.test(uri) && shell.openExternal(uri));
ipcMain.on('mic', (_e, buf) => session?.sendRealtimeInput({
  audio: { data: Buffer.from(buf).toString('base64'), mimeType: 'audio/pcm;rate=16000' },
}));
ipcMain.on('media', (_e, cmd) => ['toggle', 'next', 'previous'].includes(cmd) && media(cmd));
ipcMain.on('seek', (_e, sec) => Number.isFinite(sec) && media(`seek ${Math.max(0, sec)}`));
ipcMain.on('toggle', toggleAgent);
ipcMain.on('stop', stopAgent);
ipcMain.on('open-settings', openSetup);
ipcMain.on('quit', () => app.quit());

ipcMain.handle('settings:get', () => ({ ...settings, micHotkey }));
ipcMain.handle('settings:set', (_e, patch) => {
  const allowed = Object.fromEntries(Object.entries(patch).filter(([k]) => k in DEFAULTS));
  if ('startLogoImage' in allowed && !(allowed.startLogoImage === '' || (/^data:image\/(png|jpeg|webp|gif);base64,/.test(allowed.startLogoImage) && allowed.startLogoImage.length < 300_000))) delete allowed.startLogoImage;
  if ('dockHidden' in allowed) allowed.dockHidden = [].concat(allowed.dockHidden).map(String).slice(0, 100);
  if ('startLogoText' in allowed) allowed.startLogoText = String(allowed.startLogoText).slice(0, 16);
  return saveSettings(allowed);
});
ipcMain.handle('key:status', keyStatus);
ipcMain.handle('key:save', async (_e, k) => {
  k = String(k || '').trim();
  const r = await checkKey(k);
  if (r.ok) { fs.mkdirSync(DATA, { recursive: true }); fs.writeFileSync(KEY_FILE, safeStorage.encryptString(k)); }
  return r;
});
ipcMain.handle('key:check', () => checkKey(getKey()));
ipcMain.handle('voice:preview', (_e, voice) => previewVoice(String(voice)));
ipcMain.on('setup:done', () => { saveSettings({ setupDone: true }); setupWin?.close(); send('toast', { text: 'Say “Hey Jonny” any time', kind: 'hello' }); });
ipcMain.on('win:close', () => setupWin?.close());
ipcMain.on('win:minimize', () => setupWin?.minimize());
ipcMain.on('open-key-page', () => shell.openExternal('https://aistudio.google.com/apikey'));

// ---------- Start ----------
app.on('second-instance', openSetup);
app.on('window-all-closed', () => {}); // keep running in the tray when settings closes

function toggleMic() {
  const muted = !features.state.stats?.micMuted;
  features.sys({ cmd: 'micMute', value: muted });
  send('toast', { text: muted ? 'Microphone muted' : 'Microphone on', kind: muted ? 'micoff' : 'micon' });
}

app.whenReady().then(() => {
  createIsland();
  if (settings.dock) createDock();
  createTray();
  applyLogin();
  features.startSystem();
  applyWinKey();
  features.loadApps();
  startNowPlaying();
  startUi();
  startWake();
  applyAgents();
  if (!globalShortcut.register(HOTKEY, toggleAgent)) console.warn(`Hotkey ${HOTKEY} is taken by another app.`);
  // Ctrl+Alt+M is often taken (by Discord, drivers…), so fall back to a less common one.
  micHotkey = MIC_HOTKEYS.find((k) => globalShortcut.register(k, toggleMic)) ?? null;
  if (!settings.setupDone) openSetup();
});

app.on('will-quit', () => {
  stopAgents?.();
  winkey.stop();
  globalShortcut.unregisterAll();
  session?.close();
  features.stopSystem();   // the system helper puts Windows' taskbar back, then exits by itself
  features.phoneStop();
  for (const p of children) if (!p.keepOnQuit) p.kill();
});
