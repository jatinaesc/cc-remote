// Parse a Claude Code transcript (.jsonl) into a simple chat list for the phone.
const fs = require('fs');
const PHONE = 'Message from the user, sent from their phone:\n\n'; // marker the server puts on phone replies

function short(v, n = 300) {
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s.length > n ? s.slice(0, n) + '…' : s;
}

function toolLine(b) {
  const i = b.input || {};
  return `${b.name}: ${short(i.command || i.file_path || i.pattern || i.description || i.prompt || i, 200)}`;
}

function findMarker(v) {
  if (typeof v === 'string') return v.includes(PHONE) ? v : null;
  if (v && typeof v === 'object') for (const k in v) { const r = findMarker(v[k]); if (r) return r; }
  return null;
}

// one phone message, shown once: cut the wrapper tags Claude Code adds around hook feedback, skip an immediate repeat
function pushPhone(msgs, raw, ts) {
  const text = raw.slice(raw.indexOf(PHONE) + PHONE.length).replace(/(\s*(<\/[\w-]+>|&lt;\/[\w-]+&gt;))+\s*$/, '').trim();
  const last = msgs.at(-1);
  if (last?.phone && last.text === text) return;
  msgs.push({ role: 'user', phone: true, text, ts });
}

function parse(text) {
  let title = '', cwd = '', ask = null; // ask = question picker still open (no answer row yet)
  const msgs = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; } // last line may be mid-write
    if (o.type === 'ai-title' || o.type === 'custom-title') title = o.aiTitle || o.customTitle || title;
    if (!cwd && o.cwd) cwd = o.cwd;
    const c = o.message && o.message.content;
    // phone replies come back as Stop-hook feedback rows (isMeta), not as normal prompts
    if (o.type === 'user' && !o.isSidechain && typeof c === 'string' && c.includes(PHONE)) {
      if (ask?.text) ask = null; // any phone reply answers a text question
      pushPhone(msgs, c, o.timestamp);
      continue;
    }
    // rewake delivery (async hook stderr) is stored as an attachment/reminder, not a user row: find the marker anywhere
    // only user/attachment rows: Claude Code also copies the same text into queue-operation and api-request-blob rows
    if (!o.isSidechain && (o.type === 'user' || o.type === 'attachment') && line.includes('sent from their phone:')) {
      const hit = findMarker(o);
      if (hit) { pushPhone(msgs, hit, o.timestamp); if (ask?.text) ask = null; continue; }
    }
    if (o.isSidechain || o.isMeta) continue;
    if (ask && o.type === 'user' && Array.isArray(c) && c.some(b => b.type === 'tool_result' && b.tool_use_id === ask.id)) ask = null;
    if (o.type === 'user') {
      const t = typeof c === 'string' ? c
        : Array.isArray(c) ? c.filter(b => b.type === 'text').map(b => b.text).join('\n') : '';
      // skip slash-command wrappers, tool results and harness reminders
      if (t && !t.startsWith('<')) { msgs.push({ role: 'user', text: t, ts: o.timestamp }); if (ask?.text) ask = null; }
    } else if (o.type === 'assistant' && Array.isArray(c)) {
      for (const b of c) {
        if (b.type === 'text' && b.text.trim()) {
          // background runs ask as a ```ccr-ask JSON block (see ASK_HINT in server.js): show buttons, hide the JSON
          const m = b.text.match(/```ccr-ask\s*([\s\S]*?)```/);
          let qs = null;
          if (m) try { qs = JSON.parse(m[1]).questions; } catch {}
          if (Array.isArray(qs) && qs.length) ask = { id: `text-${o.uuid || o.timestamp}`, ts: o.timestamp, text: true, questions: qs };
          const shown = m ? b.text.replace(m[0], '').trim() : b.text;
          if (shown) msgs.push({ role: 'assistant', text: shown, ts: o.timestamp });
        }
        else if (b.type === 'tool_use') {
          if (b.name === 'AskUserQuestion' && Array.isArray(b.input?.questions)) ask = { id: b.id, ts: o.timestamp, questions: b.input.questions };
          const f = b.input && (b.input.file_path || b.input.notebook_path);
          msgs.push({ role: 'tool', text: toolLine(b), ts: o.timestamp, ...(f ? { file: f, tool: b.name } : {}) });
        }
      }
    }
  }
  return { title, cwd, msgs, ask };
}

const TAIL = 2 * 1024 * 1024; // only the end of a transcript is shown, so only the end is read

function tail(path, size) {
  const fd = fs.openSync(path, 'r');
  try {
    const n = Math.min(size, TAIL), buf = Buffer.alloc(n);
    fs.readSync(fd, buf, 0, n, size - n);
    const s = buf.toString('utf8');
    return n < size ? s.slice(s.indexOf('\n') + 1) : s; // drop the cut first line
  } finally { fs.closeSync(fd); }
}

// Title written once early and not repeated in the tail: scan line by line, never the whole file in memory.
function scanTitle(path) {
  const fd = fs.openSync(path, 'r'), buf = Buffer.alloc(1 << 20);
  let rest = '', title = '', n;
  try {
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      const lines = (rest + buf.toString('utf8', 0, n)).split('\n');
      rest = lines.pop();
      for (const l of lines) if (l.includes('"ai-title"') || l.includes('"custom-title"')) title = parse(l).title || title;
    }
  } finally { fs.closeSync(fd); }
  return title;
}

const cache = new Map(); // path -> {key, r, mtime}; re-read only when the file changes
function read(path, limit = 150) {
  const st = fs.statSync(path), key = `${st.size}:${st.mtimeMs}`;
  let c = cache.get(path);
  if (!c || c.key !== key) {
    const r = parse(tail(path, st.size));
    r.title ||= (c && c.r.title) || scanTitle(path);
    r.msgs = r.msgs.slice(-300);
    cache.set(path, c = { key, r, mtime: st.mtimeMs });
  }
  return { ...c.r, mtime: c.mtime, msgs: c.r.msgs.slice(-limit) };
}

module.exports = { parse, read, PHONE };
