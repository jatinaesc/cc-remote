// cc-remote: phone remote control for local Claude Code sessions.
// One process: chat view + replies + approvals + Web Push. Bind loopback only;
// `tailscale serve` exposes it over HTTPS to your tailnet (never use funnel).
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const webpush = require('web-push');
const transcript = require('./transcript');

// --profile NAME: one server per Claude config folder; its config, data and uploads live in profiles/NAME
const PROFILE = (process.argv.slice(2).join(' ').match(/--profile[ =]([\w-]+)/) || [])[1];
const HOME = PROFILE ? path.join(__dirname, 'profiles', PROFILE) : __dirname;
// own path per profile: Android ignores the port when it tells installed web apps on one host apart
const BASE = PROFILE ? `/${PROFILE}/` : '/';
const CFG_FILE = process.env.CCR_CONFIG || path.join(HOME, 'config.json');
if (PROFILE && !fs.existsSync(CFG_FILE)) { console.error(`No such profile: ${CFG_FILE} not found`); process.exit(1); }
const cfg = fs.existsSync(CFG_FILE) ? JSON.parse(fs.readFileSync(CFG_FILE, 'utf8')) : {};
const PORT = +process.env.CCR_PORT || cfg.port || 8787;
const ALLOWED_LOGIN = process.env.CCR_LOGIN || cfg.login || ''; // your tailscale login, e.g. you@github
const DATA = process.env.CCR_DATA || path.join(HOME, 'data.json');
const PUB = path.join(__dirname, 'public');

// ---- persisted state -------------------------------------------------------
const db = fs.existsSync(DATA) ? JSON.parse(fs.readFileSync(DATA, 'utf8')) : {};
db.vapid ||= webpush.generateVAPIDKeys();
db.subs ||= [];
db.sessions ||= {};
db.away ||= false;
// after a restart no hook is waiting on us any more
for (const s of Object.values(db.sessions)) if (s.state === 'waiting' || s.state === 'approval') s.state = 'idle'; // 'waiting' = pre-simplify data
const save = () => fs.writeFileSync(DATA, JSON.stringify(db, null, 1));
save();
// shortcut: generic subject; Apple rejects "localhost" subjects, set CCR_SUBJECT if pushes fail with BadJwtToken
webpush.setVapidDetails(process.env.CCR_SUBJECT || cfg.subject || 'mailto:cc-remote@example.com', db.vapid.publicKey, db.vapid.privateKey);

// ---- live state ------------------------------------------------------------
const outbox = new Map();  // sid -> [{text, ts, status: held|delivered|dropped}] phone replies, for acknowledgements
const box = sid => outbox.get(sid) || outbox.set(sid, []).get(sid);
const held = sid => box(sid).filter(m => m.status === 'held');
function mark(items, status) { for (const m of items) { m.status = status; m.ts = Date.now(); } }
function pruneBox(sid) { // delivered acks show until the transcript has the message; dropped ones a bit longer
  outbox.set(sid, box(sid).filter(m => m.status === 'held' || Date.now() - m.ts < (m.status === 'dropped' ? 300e3 : 120e3)));
  return outbox.get(sid);
}
const listeners = new Map(); // sid -> res of an async rewake hook: an open desk tab we can wake with a phone message
const perms = new Map();   // id -> {id, sid, tool, text, res}

const json = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
const hookOut = (res, out) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(out ? JSON.stringify(out) : ''); };
const blockWith = text => ({ decision: 'block', reason: transcript.PHONE + text });
const permOut = (allow) => ({ hookSpecificOutput: { hookEventName: 'PermissionRequest',
  decision: allow ? { behavior: 'allow' } : { behavior: 'deny', message: 'Denied by the user from their phone.' } } });

function titleOf(s) {
  try { return transcript.read(s.transcript, 1).title || path.basename(s.cwd || ''); } catch { return path.basename(s.cwd || '') || s.sid.slice(0, 8); }
}

// Sessions opened before the hooks existed have not called us yet: find them by recent transcripts.
const DEFAULT_CLAUDE_DIR = path.join(require('os').homedir(), '.claude');
const CLAUDE_DIR = path.resolve(cfg.claudeDir || DEFAULT_CLAUDE_DIR);
const PROJECTS = process.env.CCR_PROJECTS || path.join(CLAUDE_DIR, 'projects');
// A tab opened in the home folder also runs ~/.claude's hooks as project hooks: ignore sessions of another config folder.
const foreign = h => !!cfg.claudeDir && !!h.transcript_path && !path.resolve(h.transcript_path).toLowerCase().startsWith((PROJECTS + path.sep).toLowerCase());
const RECENT_MS = 12 * 3600e3;
let lastScan = 0;
function discover() {
  if (Date.now() - lastScan < 10e3) return;
  lastScan = Date.now();
  let changed = false;
  for (const dir of fs.existsSync(PROJECTS) ? fs.readdirSync(PROJECTS) : []) {
    let files = [];
    try { files = fs.readdirSync(path.join(PROJECTS, dir)).filter(f => f.endsWith('.jsonl')); } catch { continue; }
    for (const f of files) {
      const sid = f.slice(0, -6), file = path.join(PROJECTS, dir, f);
      if (db.sessions[sid]) continue;
      const mtime = fs.statSync(file).mtimeMs;
      if (Date.now() - mtime > RECENT_MS) continue;
      let cwd = '';
      try { cwd = transcript.read(file, 1).cwd; } catch {}
      db.sessions[sid] = { sid, transcript: file, cwd, state: 'unlinked', updated: mtime };
      changed = true;
    }
  }
  for (const s of Object.values(db.sessions)) { // forget stale ones that never linked
    if (s.state === 'unlinked' && Date.now() - s.updated > RECENT_MS) { delete db.sessions[s.sid]; changed = true; }
  }
  if (changed) save();
}

async function push(title, body, sid) {
  const payload = JSON.stringify({ title: cfg.name ? `${cfg.name}: ${title}` : title, body: body.slice(0, 180), url: sid ? `${BASE}#s=${sid}` : BASE, tag: sid || 'cc' });
  for (const sub of [...db.subs]) { // urgency high: Android holds back normal pushes while the phone sleeps
    try { await webpush.sendNotification(sub, payload, { urgency: 'high' }); }
    catch (e) {
      if (e.statusCode === 404 || e.statusCode === 410) { db.subs = db.subs.filter(s => s.endpoint !== sub.endpoint); save(); }
      else console.error('push failed', e.statusCode, e.body || e.message);
    }
  }
}

function releaseAll() { // away turned off: questions/permissions waiting on the phone go back to the desk
  for (const p of perms.values()) hookOut(p.res); // empty = normal local dialog
  perms.clear();
}

function setState(sid, state) { if (db.sessions[sid]) { db.sessions[sid].state = state; db.sessions[sid].updated = Date.now(); save(); } }

// ---- idle sessions: run them headless for a phone reply ------------------
// A tab sitting at its prompt has no hook running, so nothing can hand it text.
// Instead resume the same session in the background; its hooks then chat with the phone as usual.
const NPM_CLAUDE = path.join(process.env.APPDATA || '', 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
// Windows npm installs put claude.exe off PATH (only a .cmd shim is on it); everything else finds `claude` on PATH
const CLAUDE = process.env.CCR_CLAUDE || cfg.claude || (process.platform === 'win32' && fs.existsSync(NPM_CLAUDE) ? NPM_CLAUDE : 'claude');
const headlessProcs = new Map(); // sid -> child process
const recentlyActive = (s, ms = 20e3) => { try { return Date.now() - fs.statSync(s.transcript).mtimeMs < ms; } catch { return false; } };

// -p runs have no AskUserQuestion tool: Claude writes questions in this block and the phone shows buttons
const ASK_HINT = 'You are running in the background; the user reads you on their phone. The AskUserQuestion tool is NOT available. ' +
  'To ask the user questions with choices, end your reply with exactly one fenced block whose info string is ccr-ask, holding JSON like ' +
  '{"questions":[{"question":"...","header":"short","multiSelect":false,"options":[{"label":"...","description":"..."}]}]} ' +
  '(2-4 options each, up to 4 questions), then stop and wait for the answer.';
function runHeadless(s, text, item, fresh = false) {
  const cwd = s.cwd && fs.existsSync(s.cwd) ? s.cwd : require('os').homedir();
  // fresh = new session started from the phone (no desk tab to warn), else resume an existing one
  const args = ['-p', fresh ? '--session-id' : '--resume', s.sid, '--append-system-prompt', ASK_HINT];
  const env = { ...process.env, CCR_HEADLESS: '1' };
  // unset for the default folder: Claude Code looks for its login elsewhere when the variable is set
  if (cfg.claudeDir) { if (CLAUDE_DIR === DEFAULT_CLAUDE_DIR) delete env.CLAUDE_CONFIG_DIR; else env.CLAUDE_CONFIG_DIR = CLAUDE_DIR; }
  // a .js "claude" (UI test fake) runs under node
  const p = spawn(CLAUDE.endsWith('.js') ? process.execPath : CLAUDE, CLAUDE.endsWith('.js') ? [CLAUDE, ...args] : args, { cwd, windowsHide: true,
    env, stdio: ['pipe', 'ignore', 'pipe'] });
  headlessProcs.set(s.sid, p);
  s.phoneRan = !fresh;
  setState(s.sid, 'running');
  const tag = `[headless ${s.sid.slice(0, 8)}]`;
  p.stderr.on('data', d => console.error(tag, String(d).trim()));
  p.on('error', e => { console.error(tag, 'could not start claude:', e.message); item.status = 'failed'; });
  p.on('exit', code => {
    headlessProcs.delete(s.sid);
    if (code) { console.error(tag, 'exited with code', code); }
    if (db.sessions[s.sid]) setState(s.sid, 'idle');
  });
  p.stdin.on('error', () => {}); // spawn failure surfaces via 'error' above
  p.stdin.end(transcript.PHONE + text);
}

// ---- hook endpoint (called by hook.js on this PC) --------------------------
function onHook(req, res, h) {
  const sid = h.session_id;
  if (!sid || foreign(h)) return hookOut(res);
  const ev = h.hook_event_name;
  const headless = req.headers['x-ccr-headless'] === '1';
  if (headless && !db.sessions[sid]) return hookOut(res); // a plugin's own `claude -p` inside a background run, not a chat
  if (ev === 'SessionEnd') { if (!headless) { delete db.sessions[sid]; save(); } return hookOut(res); }
  const s = db.sessions[sid] ||= { sid };
  Object.assign(s, { cwd: h.cwd || s.cwd, transcript: h.transcript_path || s.transcript });

  if (ev === 'Stop') {
    const q = held(sid);
    if (q.length) { mark(q, 'delivered'); setState(sid, 'running'); return hookOut(res, blockWith(q.map(m => m.text).join('\n\n'))); }
    // turn done: never hold the tab. Phone messages reach it later through the --listen hook (or a background run).
    setState(sid, 'idle');
    if (db.away) push(titleOf(s), h.last_assistant_message || 'Done', sid);
    return hookOut(res);
  }
  if (ev === 'PreToolUse' && h.tool_name === 'AskUserQuestion') {
    const qs = h.tool_input?.questions;
    if (!db.away || !Array.isArray(qs) || !qs.length) return hookOut(res); // desk: normal picker
    const id = crypto.randomUUID();
    perms.set(id, { id, sid, tool: 'AskUserQuestion', text: qs.map(q => q.question).join('\n'),
      questions: qs.map(q => ({ question: q.question, header: q.header, multiSelect: !!q.multiSelect,
        options: (q.options || []).map(o => ({ label: o.label, description: o.description || '' })) })), res });
    setState(sid, 'approval');
    push(`${titleOf(s)}: question`, qs[0].question, sid);
    res.on('close', () => { if (perms.delete(id)) setState(sid, 'running'); });
    return;
  }
  if (ev === 'PermissionRequest') {
    if (!db.away) return hookOut(res);
    const id = crypto.randomUUID();
    const i = h.tool_input || {};
    const text = i.command || i.file_path || JSON.stringify(i).slice(0, 400);
    perms.set(id, { id, sid, tool: h.tool_name, text, res });
    setState(sid, 'approval');
    push(`${titleOf(s)}: approve ${h.tool_name}?`, text, sid);
    res.on('close', () => { if (perms.delete(id)) setState(sid, 'running'); });
    return;
  }
  if (!headless && s.phoneRan && (ev === 'UserPromptSubmit' || (ev === 'SessionStart' && h.source === 'resume'))) {
    s.phoneRan = false; save();
    // the desk tab is stale: the phone moved this session on in the background. Warn once.
    if (ev === 'UserPromptSubmit') return hookOut(res, { decision: 'block',
      reason: 'This session continued from your phone while you were away. Type /resume and pick it to load the new messages, then send your prompt again.' });
  }
  setState(sid, 'running'); // SessionStart, UserPromptSubmit
  hookOut(res);
}

// ---- phone API --------------------------------------------------------------
// what the phone shows for a session: state + one line saying what it needs from you.
// approval = permission prompt, question = answerable here, desk = picker open on the PC (read-only here)
function needOf(s, ask) {
  const p = [...perms.values()].find(x => x.sid === s.sid);
  if (p) return p.questions ? { state: 'question', need: `Question: ${p.questions[0].question}` } : { state: 'approval', need: `Approve ${p.tool}: ${p.text}`.slice(0, 160) };
  if (ask) return { state: ask.text ? 'question' : 'desk', need: `${ask.text ? 'Question' : 'Answer at the PC'}: ${ask.questions[0]?.question || ''}` };
  return { state: s.state, need: null };
}
function api(req, res, url, body) {
  const m = url.pathname.match(/^\/api\/s\/([\w-]+)(\/reply)?$/);
  if (req.method === 'GET' && url.pathname === '/api/state') {
    discover();
    const sessions = Object.values(db.sessions).sort((a, b) => (b.updated || 0) - (a.updated || 0))
      .map(s => {
        let last = null, ask = null;
        try { ({ msgs: [last = null], ask } = transcript.read(s.transcript, 1)); } catch {}
        return { sid: s.sid, title: titleOf(s), cwd: s.cwd, project: path.basename(s.cwd || '') || '—', updated: s.updated, ...needOf(s, ask),
          last: last && { role: last.role, text: last.text.slice(0, 160) } };
      });
    // folders for "New session": config first, then where your sessions ran, most recent first
    const folders = [...new Set([...(cfg.folders || []), ...sessions.map(x => x.cwd).filter(Boolean)])];
    return json(res, 200, { name: cfg.name, away: db.away, sessions, folders, vapidKey: db.vapid.publicKey,
      perms: [...perms.values()].map(({ res, ...p }) => p) });
  }
  if (req.method === 'GET' && m && !m[2]) {
    const s = db.sessions[m[1]];
    if (!s) return json(res, 404, { error: 'unknown session' });
    let t = { title: '', msgs: [] };
    try { t = transcript.read(s.transcript); } catch {}
    const mine = [...perms.values()].filter(p => p.sid === s.sid).map(({ res, ...p }) => p);
    const deskAsk = t.ask && !mine.some(p => p.questions) ? t.ask : null;
    return json(res, 200, { ...t, ask: undefined, deskAsk, title: t.title || titleOf(s),
      state: needOf(s, deskAsk).state, outbox: pruneBox(s.sid), perms: mine });
  }
  if (req.method !== 'POST') return json(res, 404, { error: 'not found' });
  if (m && m[2]) {
    const sid = m[1], text = String(body.text || '').trim();
    if (!db.sessions[sid]) return json(res, 404, { error: 'unknown session' });
    if (!text) return json(res, 400, { error: 'empty message' });
    // same message id twice (phone retried the request) = one message
    const id = typeof body.id === 'string' ? body.id.slice(0, 64) : null;
    const dup = id && pruneBox(sid).find(o => o.id === id);
    if (dup) return json(res, 200, { delivered: dup.status === 'delivered', queued: dup.status === 'held', duplicate: true });
    const l = listeners.get(sid);
    if (l && db.sessions[sid].state !== 'running') {
      listeners.delete(sid); setState(sid, 'running');
      l.writeHead(200, { 'content-type': 'text/plain' }); l.end(transcript.PHONE + text);
      box(sid).push({ text, id, ts: Date.now(), status: 'delivered' });
      return json(res, 200, { delivered: true, woke: true });
    }
    const s = db.sessions[sid];
    // "running" with no transcript write for 10 min = tab closed or killed mid-turn, not a live turn
    const atPrompt = ['idle', 'unlinked'].includes(s.state) || (s.state === 'running' && !recentlyActive(s, 600e3));
    // idle = its Stop hook ran, the turn is over. The 20s quiet check only guards sessions we never heard from.
    if (atPrompt && !headlessProcs.has(sid) && (s.state === 'idle' || !recentlyActive(s))) {
      const item = { text, id, ts: Date.now(), status: 'delivered' };
      box(sid).push(item);
      runHeadless(s, text, item);
      return json(res, 200, { delivered: true, headless: true });
    }
    box(sid).push({ text, id, ts: Date.now(), status: 'held' });
    return json(res, 200, { delivered: false, queued: true });
  }
  const pm = url.pathname.match(/^\/api\/perm\/([\w-]+)$/);
  if (pm) {
    const p = perms.get(pm[1]);
    if (!p) return json(res, 404, { error: 'approval already answered or expired' });
    if (p.questions) {
      const a = body.answers && typeof body.answers === 'object' ? body.answers : {};
      const lines = p.questions.map(q => `- ${q.question} → ${String(a[q.question] ?? '').trim() || '(no answer)'}`);
      if (lines.some(l => l.endsWith('(no answer)'))) return json(res, 400, { error: 'Answer every question.' });
      perms.delete(p.id); setState(p.sid, 'running');
      // deny + reason is the reliable way to hand answers back: Claude reads the reason and carries on
      hookOut(p.res, { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
        permissionDecisionReason: `The user answered these questions from their phone. Use these answers and continue; do not ask again.\n${lines.join('\n')}` } });
      box(p.sid).push({ text: lines.join('\n'), ts: Date.now(), status: 'delivered' });
      return json(res, 200, { ok: true });
    }
    perms.delete(p.id); setState(p.sid, 'running');
    hookOut(p.res, permOut(body.allow === true));
    return json(res, 200, { ok: true });
  }
  if (url.pathname === '/api/new') {
    const cwd = String(body.cwd || '').trim(), text = String(body.text || '').trim();
    if (!text) return json(res, 400, { error: 'Write what Claude should do.' });
    let isDir = false;
    try { isDir = path.isAbsolute(cwd) && fs.statSync(cwd).isDirectory(); } catch {}
    if (!isDir) return json(res, 400, { error: `Folder not found on the PC: ${cwd || '(empty)'}` });
    const sid = crypto.randomUUID();
    const s = db.sessions[sid] = { sid, cwd, state: 'running', updated: Date.now() };
    save();
    const item = { text, ts: Date.now(), status: 'delivered' };
    box(sid).push(item);
    runHeadless(s, text, item, true);
    return json(res, 200, { sid });
  }
  if (url.pathname === '/api/away') {
    db.away = body.on === true; save();
    if (!db.away) releaseAll();
    return json(res, 200, { away: db.away });
  }
  if (url.pathname === '/api/subscribe') {
    const sub = body.subscription;
    if (!sub || !sub.endpoint) return json(res, 400, { error: 'bad subscription' });
    db.subs = db.subs.filter(s => s.endpoint !== sub.endpoint).concat(sub); save();
    push('cc-remote', 'Notifications are on.');
    return json(res, 200, { ok: true });
  }
  json(res, 404, { error: 'not found' });
}

// ---- files: PC -> phone (files the session touched) and phone -> PC (uploads) ----
const UPLOADS = process.env.CCR_UPLOADS || path.join(HOME, 'uploads');
const MAX_FILE = 25 * 1024 * 1024;
const uploadDir = sid => path.join(UPLOADS, sid);

function sessionFiles(s) {
  const seen = new Map(); // path -> last tool that touched it
  try { for (const m of transcript.read(s.transcript, 300).msgs) if (m.file) seen.set(path.resolve(m.file), m.tool); } catch {}
  try { for (const f of fs.readdirSync(uploadDir(s.sid))) seen.set(path.join(uploadDir(s.sid), f), 'Upload'); } catch {}
  return [...seen].map(([p, tool]) => {
    let st = null;
    try { st = fs.statSync(p); } catch {}
    return { path: p, name: path.basename(p), dir: path.dirname(p), tool, size: st && st.isFile() ? st.size : null, mtime: st ? st.mtimeMs : 0 };
  }).sort((a, b) => b.mtime - a.mtime);
}

// Only files this session touched (or you uploaded to it) can be fetched: the phone must not read any file on the PC.
const SHOW = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.pdf': 'application/pdf' };
const TEXT = new Set(['.txt', '.md', '.json', '.js', '.ts', '.tsx', '.jsx', '.py', '.cs', '.css', '.html', '.htm', '.svg', '.xml', '.yml', '.yaml', '.log', '.csv', '.sql', '.sh', '.ps1', '.cmd', '.env.example', '.toml', '.ini', '.go', '.rs', '.java', '.php', '.rb']);
const RENDER = { '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.svg': 'image/svg+xml' };
function sendFile(res, sid, p, render) {
  const s = db.sessions[sid];
  if (!s || !p) return json(res, 404, { error: 'not found' });
  const want = path.resolve(p);
  if (!sessionFiles(s).some(f => f.path === want)) return json(res, 404, { error: 'not found' });
  let st;
  try { st = fs.statSync(want); } catch { return json(res, 404, { error: 'file no longer exists' }); }
  if (!st.isFile()) return json(res, 404, { error: 'not a file' });
  if (st.size > MAX_FILE) return json(res, 413, { error: 'file over 25 MB' });
  const ext = path.extname(want).toLowerCase();
  // html/svg come back as plain text unless render=1; then they run as a page in a sandbox WITHOUT
  // allow-same-origin: an opaque origin that cannot read this server's API (needs x-ccr + CORS, never granted)
  const page = render && RENDER[ext];
  const type = page || SHOW[ext] || (TEXT.has(ext) ? 'text/plain; charset=utf-8' : 'application/octet-stream');
  const csp = page ? 'sandbox allow-scripts allow-forms allow-popups allow-modals' : "sandbox; default-src 'none'";
  res.writeHead(200, { 'content-type': type, 'content-length': st.size, 'x-content-type-options': 'nosniff',
    ...(SHOW[ext] ? {} : { 'content-security-policy': csp }), // images/PDF render natively and run no script
    'content-disposition': `${type === 'application/octet-stream' ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(path.basename(want))}` });
  fs.createReadStream(want).pipe(res);
}

function upload(req, res, sid) {
  if (!db.sessions[sid]) return json(res, 404, { error: 'unknown session' });
  const name = path.basename(decodeURIComponent(req.headers['x-filename'] || 'upload')).replace(/[^\w.\- ]/g, '_').slice(-80) || 'upload';
  fs.mkdirSync(uploadDir(sid), { recursive: true });
  const dest = path.join(uploadDir(sid), `${Date.now()}-${name}`);
  const out = fs.createWriteStream(dest);
  let size = 0, failed = false;
  const fail = (code, msg) => { if (failed) return; failed = true; out.destroy(); fs.rm(dest, () => {}); json(res, code, { error: msg }); };
  req.on('data', c => { size += c.length; if (size > MAX_FILE) { fail(413, 'file over 25 MB'); req.destroy(); } });
  req.pipe(out);
  out.on('error', e => fail(500, `could not save: ${e.message}`));
  out.on('finish', () => { if (!failed) json(res, 200, { path: dest, name, size }); });
}

// ---- static ----------------------------------------------------------------
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/manifest+json', '.png': 'image/png' };
function serveStatic(res, p) {
  if (PROFILE && (p === '/' || p + '/' === BASE)) { res.writeHead(302, { location: BASE }); return res.end(); }
  if (p === BASE) p = '/';
  if (p === '/manifest.json') return json(res, 200, { ...JSON.parse(fs.readFileSync(path.join(PUB, 'manifest.json'), 'utf8')),
    ...(cfg.name ? { name: `${cfg.name} Claude`, short_name: `${cfg.name} Claude` } : {}), id: BASE, start_url: BASE, scope: BASE });
  const own = /^\/icon-(192|512)\.png$/.test(p) && path.join(HOME, p); // a profile can bring its own icon
  if (PROFILE && own && fs.existsSync(own)) { res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-cache' }); return fs.createReadStream(own).pipe(res); }
  const f = path.join(PUB, p === '/' ? 'index.html' : path.normalize(p).replace(/^[\\/]+/, ''));
  if (!f.startsWith(PUB) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) return json(res, 404, { error: 'not found' });
  res.writeHead(200, { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream', 'cache-control': 'no-cache' });
  fs.createReadStream(f).pipe(res);
}

// ---- server + access checks ------------------------------------------------
const server = http.createServer((req, res) => {
  const host = (req.headers.host || '').split(':')[0].toLowerCase();
  // tailscale serve passes the caller's Host header through, so "localhost" alone proves nothing. Any header a proxy
  // adds means the request came over the network. Check that it is there, not its value: an empty Host makes it empty.
  const proxied = Object.keys(req.headers).some(h => /^(x-forwarded-|tailscale-)/.test(h));
  const local = (host === '127.0.0.1' || host === 'localhost') && !proxied;
  // Host check stops DNS-rebinding pages from reaching this loopback server.
  if (!local && !host.endsWith('.ts.net')) return json(res, 403, { error: 'bad host' });
  if (!local) {
    const login = req.headers['tailscale-user-login'];
    if (!login || (ALLOWED_LOGIN && login !== ALLOWED_LOGIN)) return json(res, 403, { error: 'tailnet user not allowed' });
  }
  const url = new URL(req.url, 'http://x');
  if (req.method === 'POST' && req.headers['x-ccr'] !== '1') return json(res, 403, { error: 'missing x-ccr header' }); // CSRF guard
  const up = url.pathname.match(/^\/api\/s\/([\w-]+)\/upload$/);
  if (up && req.method === 'POST') return upload(req, res, up[1]);
  const fl = url.pathname.match(/^\/api\/s\/([\w-]+)\/files$/);
  if (fl && req.method === 'GET') return json(res, db.sessions[fl[1]] ? 200 : 404, db.sessions[fl[1]] ? sessionFiles(db.sessions[fl[1]]) : { error: 'unknown session' });
  if (url.pathname === '/api/file' && req.method === 'GET') return sendFile(res, url.searchParams.get('sid'), url.searchParams.get('path'), url.searchParams.get('render') === '1');
  let raw = '';
  req.on('data', c => { raw += c; if (raw.length > 1e6) req.destroy(); });
  req.on('end', () => {
    let body = {};
    try { body = raw ? JSON.parse(raw) : {}; } catch { return json(res, 400, { error: 'bad json' }); }
    if (url.pathname === '/hook/listen') {
      if (!local || req.method !== 'POST') return json(res, 403, { error: 'local only' });
      const sid = body.session_id;
      if (!sid || foreign(body) || req.headers['x-ccr-headless'] === '1') return json(res, 204, {}); // background runs exit on their own
      listeners.get(sid)?.end(); // newer turn replaces the old listener
      listeners.set(sid, res);
      res.on('close', () => { if (listeners.get(sid) === res) listeners.delete(sid); });
      return;
    }
    if (url.pathname === '/hook/event') return local && req.method === 'POST' ? onHook(req, res, body) : json(res, 403, { error: 'local only' });
    if (url.pathname.startsWith('/api/')) return api(req, res, url, body);
    serveStatic(res, url.pathname);
  });
});
server.requestTimeout = 0; // Stop hooks hold their request open while waiting for a reply
server.listen(PORT, '127.0.0.1', () => console.log(`cc-remote on http://127.0.0.1:${PORT}${BASE}  away=${db.away}`));
