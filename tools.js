// Everything Jonny is allowed to do on the PC. Each tool = a declaration Gemini sees + the code that runs it.
const { shell } = require('electron');
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Type } = require('@google/genai');

const ps = (cmd) => new Promise((ok, fail) =>
  execFile('powershell', ['-NoProfile', '-Command', cmd], { windowsHide: true, maxBuffer: 1 << 24 },
    (err, out) => (err ? fail(err) : ok(out))));

let startApps; // ponytail: cached once per run, restart the app to see newly installed apps
async function findApp(name) {
  startApps ??= [].concat(JSON.parse(await ps('Get-StartApps | Select-Object Name, AppID | ConvertTo-Json -Compress')));
  const q = name.toLowerCase().trim();
  const hits = startApps.filter(a => a.Name.toLowerCase().includes(q));
  return hits.find(a => a.Name.toLowerCase() === q) ?? hits.sort((a, b) => a.Name.length - b.Name.length)[0];
}

const SEARCH_ROOTS = ['Desktop', 'Documents', 'Downloads', 'Pictures', 'Music', 'Videos'].map(d => path.join(os.homedir(), d));
function searchFiles(query) {
  const q = query.toLowerCase(), found = [];
  const walk = (dir, depth) => {
    if (depth > 4 || found.length >= 15) return;
    let entries; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.') || e.name === 'node_modules') continue;
      const p = path.join(dir, e.name);
      if (e.name.toLowerCase().includes(q)) found.push(p);
      if (e.isDirectory()) walk(p, depth + 1);
    }
  };
  SEARCH_ROOTS.forEach(r => walk(r, 0));
  return found.slice(0, 15);
}

// Only documents, media and folders: never anything that runs code.
const OPENABLE = /\.(pdf|docx?|xlsx?|pptx?|txt|md|csv|png|jpe?g|gif|webp|heic|mp3|m4a|flac|wav|mp4|mkv|mov)$/i;

// "ctrl+shift+t" -> "^+t" for SendKeys. The Windows key can't be sent this way.
const NAMED = {
  enter: '{ENTER}', return: '{ENTER}', tab: '{TAB}', esc: '{ESC}', escape: '{ESC}', backspace: '{BACKSPACE}',
  delete: '{DELETE}', del: '{DELETE}', up: '{UP}', down: '{DOWN}', left: '{LEFT}', right: '{RIGHT}',
  home: '{HOME}', end: '{END}', pageup: '{PGUP}', pagedown: '{PGDN}', space: ' ', insert: '{INSERT}',
  ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`f${i + 1}`, `{F${i + 1}}`])),
};
const MODS = { ctrl: '^', control: '^', shift: '+', alt: '%' };
function toSendKeys(combo) {
  const parts = combo.toLowerCase().replace(/\s+/g, '').split('+').filter(Boolean);
  if (!parts.length) throw new Error('No keys given.');
  const key = parts.pop();
  let mods = '';
  for (const m of parts) {
    if (!MODS[m]) throw new Error(`Unsupported modifier "${m}" (use ctrl, shift or alt).`);
    mods += MODS[m];
  }
  const k = NAMED[key] ?? (key.length === 1 ? (/[+^%~(){}[\]]/.test(key) ? `{${key}}` : key) : null);
  if (!k) throw new Error(`Unknown key "${key}".`);
  return mods + k;
}

// ----- Claude Code -----
// A project folder by name ("notch island" finds ~\notch-island), searched two levels deep in the usual places.
const squash = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
function findFolder(name, roots = [os.homedir(), ...SEARCH_ROOTS.slice(0, 3), path.join(os.homedir(), 'source', 'repos')]) {
  if (!name) return os.homedir();
  if (path.isAbsolute(name)) { try { return fs.statSync(name).isDirectory() ? name : null; } catch { return null; } }
  const q = squash(name); let partial = null;
  const dirs = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules' && e.name !== 'AppData').map((e) => path.join(d, e.name)); } catch { return []; } };
  for (const level of [roots, roots.flatMap(dirs)]) {
    for (const d of level.flatMap(dirs)) {
      const n = squash(path.basename(d));
      if (n === q) return d;
      if (!partial && q.length >= 3 && n.includes(q)) partial = d;
    }
  }
  return partial;
}
// Arguments for Windows Terminal. A ';' starts a new tab in wt and quotes break its parsing, so both are swapped out.
function claudeArgs(folder, mode, task) {
  const args = ['-d', folder, '--title', `Claude Code: ${path.basename(folder) || folder}`, 'claude'];
  if (mode === 'continue') args.push('--continue');
  else if (mode === 'pick') args.push('--resume');
  else if (task) args.push(task.replace(/;/g, ',').replace(/"/g, "'"));
  return args;
}

const S = (description) => ({ type: Type.STRING, description });
const tool = (name, description, props, run, required = Object.keys(props)) => ({
  decl: { name, description, parameters: { type: Type.OBJECT, properties: props, required } },
  run,
});

/**
 * ctx: { media(cmd), sys(command), addReminder(text, at), ui(request) -> reply, lookAtScreen() -> string|{result,image}, endConversation() }
 */
function createTools(ctx) {
  const list = [
    tool('open_app', 'Open an installed Windows app by name, e.g. "spotify", "discord", "notepad".',
      { name: S('App name') },
      async ({ name }) => {
        const a = await findApp(name);
        if (!a) return `No installed app matches "${name}".`;
        spawn('explorer.exe', [`shell:AppsFolder\\${a.AppID}`], { detached: true, stdio: 'ignore' }).unref();
        return `Opened ${a.Name}.`;
      }),
    tool('media', 'Control the music or video that is playing.',
      { action: { type: Type.STRING, enum: ['play_pause', 'next', 'previous', 'mute', 'unmute'] } },
      async ({ action }) => {
        if (action === 'mute' || action === 'unmute') ctx.sys({ cmd: 'mute', value: action === 'mute' });
        else ctx.media({ play_pause: 'toggle', next: 'next', previous: 'previous' }[action]);
        return `Done: ${action}.`;
      }),
    tool('set_volume', 'Set the PC volume, 0 to 100.',
      { level: { type: Type.INTEGER } },
      async ({ level }) => {
        const v = Math.round(Math.min(100, Math.max(0, Number(level) || 0)));
        ctx.sys({ cmd: 'volume', value: v });
        if (v > 0) ctx.sys({ cmd: 'mute', value: false });
        return `Volume set to ${v}%.`;
      }),
    tool('mute_microphone', 'Mute or unmute the user\'s microphone in every app.',
      { muted: { type: Type.BOOLEAN } },
      async ({ muted }) => { ctx.sys({ cmd: 'micMute', value: !!muted }); return muted ? 'Mic muted.' : 'Mic on.'; }),
    tool('open_url', 'Open a web page in the default browser. For questions you cannot answer, open a Google search URL.',
      { url: S('Full http(s) URL') },
      async ({ url }) => {
        let u; try { u = new URL(url); } catch { return 'That is not a valid URL.'; }
        if (!/^https?:$/.test(u.protocol)) return 'Only http and https links can be opened.';
        await shell.openExternal(u.href);
        return `Opened ${u.host}.`;
      }),
    tool('add_reminder', 'Remind the user about something after a number of minutes. Reminders are saved and show in the island.',
      { text: S('What to remind about'), minutes: { type: Type.NUMBER } },
      async ({ text, minutes }) => {
        const at = Date.now() + Math.max(0, Number(minutes) || 0) * 60_000;
        ctx.addReminder(text, at);
        return `Reminder set for ${new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.`;
      }),
    tool('search_files', 'Find files or folders by name in the user\'s Desktop, Documents, Downloads, Pictures, Music and Videos.',
      { query: S('Part of the file name') },
      async ({ query }) => { const r = searchFiles(query); return r.length ? r.join('\n') : 'Nothing found.'; }),
    tool('open_file', 'Open a document, picture, video or folder found with search_files.',
      { path: S('Full path from search_files') },
      async ({ path: p }) => {
        const full = path.resolve(p);
        if (!full.startsWith(os.homedir() + path.sep)) return 'I can only open files in your user folder.';
        let st; try { st = fs.statSync(full); } catch { return 'That file does not exist.'; }
        if (!st.isDirectory() && !OPENABLE.test(full)) return 'For safety I only open documents, media and folders.';
        const err = await shell.openPath(full);
        return err || `Opened ${path.basename(full)}.`;
      }),

    // ----- Screen navigation -----
    tool('look_at_screen', 'Take a screenshot of the screen so you can see what is on it. Use it when the user asks about what is on screen or when you need to see before acting.',
      {}, async () => ctx.lookAtScreen()),
    tool('list_screen_items', 'List the clickable things (buttons, links, tabs, menu items, text boxes) in the window the user is using, each with a number.',
      {}, async () => {
        const r = await ctx.ui({ cmd: 'list' });
        if (!r.ok) return r.error;
        return `Window: ${r.window}\n${(r.items || []).join('\n') || 'No clickable items found. Try look_at_screen.'}`;
      }),
    tool('click_item', 'Click an item by its number from the latest list_screen_items.',
      { number: { type: Type.INTEGER } },
      async ({ number }) => { const r = await ctx.ui({ cmd: 'click', i: number }); return r.ok ? `Done: ${r.did}.` : r.error; }),
    tool('type_text', 'Type text into whatever has keyboard focus (click a text box first).',
      { text: S('Text to type') },
      async ({ text }) => { const r = await ctx.ui({ cmd: 'type', text }); return r.ok ? 'Typed it.' : r.error; }),
    tool('press_keys', 'Press a key or shortcut, e.g. "enter", "ctrl+t", "alt+left", "ctrl+shift+n", "pagedown".',
      { keys: S('Key combination') },
      async ({ keys }) => {
        let k; try { k = toSendKeys(keys); } catch (e) { return e.message; }
        const r = await ctx.ui({ cmd: 'keys', keys: k });
        return r.ok ? `Pressed ${keys}.` : r.error;
      }),
    tool('list_windows', 'List the titles of the open windows.',
      {}, async () => { const r = await ctx.ui({ cmd: 'windows' }); return r.ok ? r.windows.join('\n') : r.error; }),
    tool('switch_to_window', 'Bring an open window to the front by part of its title, e.g. "discord" or "chrome".',
      { title: S('Part of the window title') },
      async ({ title }) => { const r = await ctx.ui({ cmd: 'switch', title }); return r.ok ? `Done: ${r.did}.` : r.error; }),

    tool('open_claude_code', 'Open a Claude Code session (the AI coding assistant) in a Windows Terminal window. Use it when the user asks for Claude, Claude Code or a coding session, optionally in a project folder and with a task to start on.',
      {
        folder: S('Project folder name or full path, e.g. "notch island". Leave empty for the home folder.'),
        mode: { type: Type.STRING, enum: ['new', 'continue', 'pick'], description: 'new = fresh session (default); continue = pick up the last session in that folder; pick = choose from past sessions' },
        task: S('Optional first message to give Claude, in the user\'s words'),
      },
      async ({ folder, mode, task }) => {
        const dir = findFolder(String(folder || '').trim());
        if (!dir) return `I couldn't find a folder called "${folder}".`;
        const p = spawn('wt.exe', claudeArgs(dir, mode, String(task || '').trim()), { detached: true, stdio: 'ignore' });
        const failed = await new Promise((ok) => { p.once('error', () => ok(true)); setTimeout(() => ok(false), 800); });
        if (failed) return 'Windows Terminal is not installed, so I could not open Claude Code.';
        p.unref();
        return `Opened Claude Code in ${dir}${mode === 'continue' ? ', continuing the last session' : mode === 'pick' ? ', showing past sessions' : task ? ' with that task' : ''}.`;
      }, []),
    tool('end_conversation', 'End the conversation when the user says goodbye, "that\'s all", "bye Jonny" or similar. Say a short goodbye first.',
      {}, async () => { ctx.endConversation(); return 'Ending after your goodbye.'; }),
  ];
  return Object.fromEntries(list.map(t => [t.decl.name, t]));
}

module.exports = { createTools, toSendKeys, findFolder };

// Self-check: node tools.js  (runs outside Electron, so only the pure parts)
if (require.main === module) {
  const assert = require('assert');
  assert.strictEqual(toSendKeys('ctrl+t'), '^t');
  assert.strictEqual(toSendKeys('Ctrl + Shift + N'), '^+n');
  assert.strictEqual(toSendKeys('enter'), '{ENTER}');
  assert.strictEqual(toSendKeys('alt+left'), '%{LEFT}');
  assert.strictEqual(toSendKeys('f5'), '{F5}');
  assert.strictEqual(toSendKeys('shift+%'), '+{%}');
  assert.throws(() => toSendKeys('win+d'));
  assert.throws(() => toSendKeys('ctrl+banana'));
  assert.deepStrictEqual(claudeArgs('C:\\p\\app', 'new', 'fix "bugs"; then test').slice(-2), ['claude', "fix 'bugs', then test"]);
  assert.deepStrictEqual(claudeArgs('C:\\p\\app', 'continue', 'ignored').slice(-2), ['claude', '--continue']);
  assert.strictEqual(path.basename(findFolder('notch island') || ''), 'notch-island');
  assert.strictEqual(findFolder(''), os.homedir());
  assert.strictEqual(findFolder('zzqq-no-such-folder'), null);
  console.log('tools.js self-check passed');
}
