// Watches Claude Code sessions on this PC (their logs in ~/.claude/projects) so the island can show
// which agents are working, which are done, and which are waiting on you.
const fs = require('fs');
const path = require('path');
const os = require('os');

const ROOT = path.join(os.homedir(), '.claude', 'projects');
const RECENT = 30 * 60 * 1000; // sessions touched in the last 30 minutes count as live

// The state from the last real message in a log.
// ponytail: "needs you" = a tool call with no result for 20 s (usually a permission prompt); the logs don't say it outright.
function stateOf(entries, idleMs) {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e.isSidechain || (e.type !== 'user' && e.type !== 'assistant')) continue;
    const m = e.message || {};
    if (e.type === 'assistant') {
      if (m.stop_reason === 'end_turn' || m.stop_reason === 'stop_sequence') return 'done';
      if (m.stop_reason === 'tool_use' || (Array.isArray(m.content) && m.content.some((c) => c.type === 'tool_use'))) return idleMs > 20000 ? 'waiting' : 'working';
      return idleMs > 60000 ? 'done' : 'working';
    }
    // A prompt or a tool result: Claude is on it, unless nothing has happened for a long while (interrupted).
    return idleMs > 5 * 60000 ? 'done' : 'working';
  }
  return null;
}

function lastText(entries) {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e.isSidechain || e.type !== 'assistant') continue;
    const c = e.message?.content;
    const t = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((x) => x.type === 'text').map((x) => x.text).join(' ') : '';
    if (t.trim()) return t.replace(/\s+/g, ' ').trim().slice(0, 140);
  }
  return '';
}

function tail(file, size) {
  const fd = fs.openSync(file, 'r');
  try {
    const len = Math.min(size, fs.fstatSync(fd).size), buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, Math.max(0, fs.fstatSync(fd).size - len));
    return buf.toString('utf8').split('\n').slice(1).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
  } finally { fs.closeSync(fd); }
}

const starts = new Map();
function startCwd(file) {
  if (starts.has(file)) return starts.get(file);
  let cwd = null;
  try {
    const fd = fs.openSync(file, 'r'), buf = Buffer.alloc(64 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0); fs.closeSync(fd);
    cwd = buf.toString('utf8', 0, n).match(/"cwd":"((?:[^"\\]|\\.)*)"/)?.[1];
    if (cwd) cwd = JSON.parse(`"${cwd}"`);
  } catch {}
  if (cwd) starts.set(file, cwd);
  return cwd;
}

function scan(now = Date.now()) {
  const out = [];
  let dirs = [];
  try { dirs = fs.readdirSync(ROOT, { withFileTypes: true }).filter((d) => d.isDirectory()); } catch { return out; }
  for (const d of dirs) {
    let files = [];
    try { files = fs.readdirSync(path.join(ROOT, d.name)).filter((f) => f.endsWith('.jsonl')); } catch { continue; }
    for (const f of files) {
      const file = path.join(ROOT, d.name, f);
      let st; try { st = fs.statSync(file); } catch { continue; }
      if (now - st.mtimeMs > RECENT) continue;
      let entries; try { entries = tail(file, 256 * 1024); } catch { continue; }
      const state = stateOf(entries, now - st.mtimeMs);
      if (!state) continue;
      const cwd = startCwd(file) || entries.findLast((e) => e.cwd)?.cwd || d.name; // the folder the session began in
      out.push({ id: f.replace(/\.jsonl$/, ''), folder: path.basename(cwd), cwd, state, text: lastText(entries), at: st.mtimeMs });
    }
  }
  return out.sort((a, b) => b.at - a.at).slice(0, 8);
}

// Polls every few seconds; onChange(list, changes) gets the sessions whose state moved.
function watch(onChange, everyMs = 3000) {
  let prev = new Map(), timer = null;
  const tick = () => {
    const list = scan(), changes = [];
    for (const a of list) { const was = prev.get(a.id); if (was && was !== a.state) changes.push(a); }
    const key = JSON.stringify(list.map((a) => [a.id, a.state, a.text]));
    if (key !== tick.last || changes.length) { tick.last = key; onChange(list, changes); }
    prev = new Map(list.map((a) => [a.id, a.state]));
  };
  tick(); timer = setInterval(tick, everyMs);
  return () => clearInterval(timer);
}

module.exports = { scan, watch, stateOf };

// Self-check: node agents.js
if (require.main === module) {
  const a = (role, extra = {}) => ({ type: role, message: { role, ...extra } });
  const assert = require('assert');
  assert.equal(stateOf([a('user'), a('assistant', { stop_reason: 'end_turn' })], 1000), 'done');
  assert.equal(stateOf([a('assistant', { stop_reason: 'tool_use' })], 2000), 'working');
  assert.equal(stateOf([a('assistant', { stop_reason: 'tool_use' })], 30000), 'waiting');
  assert.equal(stateOf([a('user')], 1000), 'working');
  assert.equal(stateOf([a('assistant', { stop_reason: 'end_turn' }), { ...a('assistant', { stop_reason: 'tool_use' }), isSidechain: true }], 1000), 'done');
  console.log('ok', scan().map((x) => `${x.folder}: ${x.state}`));
}
