// Phone UI. Everything is rendered with textContent: transcripts hold arbitrary text.
const $ = id => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const post = (url, body) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-ccr': '1' }, body: JSON.stringify(body) })
  .then(async r => { const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || r.status); return j; });
const STATE = { running: 'working', approval: 'approve?', question: 'question', desk: 'answer at PC', idle: 'ready', unlinked: 'ready' };
const NEEDS = x => ['approval', 'question', 'desk'].includes(x.state);
const FILTERS = [
  ['all', 'All', () => true],
  ['you', 'Needs you', NEEDS],
  ['running', 'Working', x => x.state === 'running'],
  ['ready', 'Ready', x => x.state === 'idle' || x.state === 'unlinked'],
];
const sidFromHash = () => (location.hash.match(/s=([\w-]+)/) || [])[1];
const filesView = () => /[&#]v=files/.test(location.hash);
const fileUrl = (sid, p) => `/api/file?sid=${sid}&path=${encodeURIComponent(p)}`;
const PAGE = /\.(html?|svg)$/i;
// html/svg open as a working page (server runs it in an opaque-origin sandbox); "source" links use fileUrl
const viewUrl = (sid, p) => fileUrl(sid, p) + (PAGE.test(p) ? '&render=1' : '');
const IMG = /\.(png|jpe?g|gif|webp)$/i;
const kb = n => n == null ? 'missing' : n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1048576).toFixed(1)} MB`;

// view prefs survive reloads
const prefs = Object.assign({ filter: 'all', project: '', tools: true }, JSON.parse(localStorage.ccr || '{}'));
const savePrefs = () => { localStorage.ccr = JSON.stringify(prefs); };
let vapidKey = '', lastCount = -1, flash = '', away = false, showHelp = false, showNew = false, lastState = null;

function ago(t) { const s = (Date.now() - (t || 0)) / 1000; return s < 60 ? 'now' : s < 3600 ? `${s / 60 | 0}m ago` : s < 86400 ? `${s / 3600 | 0}h ago` : `${s / 86400 | 0}d ago`; }

function setAway(on) {
  away = on;
  $('away').textContent = on ? 'Away ON' : 'At desk';
  $('away').classList.toggle('on', on);
  $('away').setAttribute('aria-pressed', on);
}

// AskUserQuestion picker: tap options (several if multiSelect), or type your own answer
const qDraft = {}; // id -> {picked, typed}: survives the 3s re-render
function questionCard(p, submit = answers => post(`/api/perm/${p.id}`, { answers })) {
  const st = qDraft[p.id] ||= { picked: p.questions.map(() => new Set()), typed: [] };
  const d = el('div', 'perm'), picked = st.picked, own = [];
  d.append(el('b', null, 'Claude asks'));
  p.questions.forEach((q, i) => {
    d.append(el('p', null, q.question));
    for (const o of q.options) {
      const b = el('button', 'opt', o.label);
      if (o.description) b.append(el('small', 'meta', ` — ${o.description}`));
      b.onclick = () => {
        if (!q.multiSelect) { picked[i].clear(); b.parentNode.querySelectorAll(`.opt[data-q="${i}"]`).forEach(x => x.classList.remove('on')); }
        picked[i].has(o.label) ? picked[i].delete(o.label) : picked[i].add(o.label);
        b.classList.toggle('on', picked[i].has(o.label));
      };
      b.dataset.q = i; b.classList.toggle('on', picked[i].has(o.label));
      d.append(b);
    }
    own[i] = el('input'); own[i].placeholder = 'Or type your own answer'; own[i].value = st.typed[i] || '';
    own[i].oninput = () => { st.typed[i] = own[i].value; };
    d.append(own[i]);
  });
  const send = el('button', 'ok', 'Send answers');
  send.onclick = () => {
    const answers = {};
    p.questions.forEach((q, i) => { answers[q.question] = own[i].value.trim() || [...picked[i]].join(', '); });
    if (Object.values(answers).some(v => !v)) return alert('Answer every question.');
    send.disabled = true;
    submit(answers).then(tick).catch(e => alert(e.message));
  };
  d.append(send);
  return d;
}

// picker already open in the desk tab: the phone can show it but not answer it
function deskAskCard(a) {
  const d = el('div', 'perm');
  d.append(el('b', null, 'Claude asks (open at the desk)'));
  for (const q of a.questions) {
    d.append(el('p', null, q.question));
    for (const o of q.options || []) d.append(el('div', 'opt', o.label + (o.description ? ` — ${o.description}` : '')));
  }
  d.append(el('small', 'meta', 'This question is on the PC screen and must be answered there. This tab started before phone questions were set up: reopen it with claude --resume, and its next questions come to the phone.'));
  return d;
}

function permCard(p) {
  if (p.questions) return questionCard(p);
  const d = el('div', 'perm');
  d.append(el('b', null, `Approve ${p.tool}?`), el('pre', null, p.text));
  const yes = el('button', 'ok', 'Allow'), no = el('button', 'bad', 'Deny');
  const answer = allow => post(`/api/perm/${p.id}`, { allow }).then(tick).catch(e => alert(e.message));
  yes.onclick = () => answer(true); no.onclick = () => answer(false);
  d.append(yes, no);
  return d;
}

function helpCard() {
  const d = el('div', 'help');
  for (const [k, v] of [
    ['Away ON', 'alerts on, and questions/permissions come to the phone as buttons. Off: they show on the PC (read-only copy here). Messages work either way.'],
    ['ready', 'between turns. Your message goes straight in: into the open tab, or a background run if no tab is open.'],
    ['working', 'Claude is mid-turn. Your message waits and goes in when the turn ends.'],
    ['approve?', 'Claude wants to run something. Allow or Deny in the chat.'],
    ['question', 'Claude asks you something. Tap your answer in the chat.'],
    ['answer at PC', 'a question is open on the PC screen. You can read it here, but answer it there.'],
  ]) { const p = el('p'); p.append(el('b', null, k), document.createTextNode(` — ${v}`)); d.append(p); }
  const close = el('button', null, 'Got it'); close.onclick = () => { showHelp = false; renderList(lastState); };
  d.append(close, el('p'));
  return d;
}

// keeps what you typed while the 3s poll re-renders the list
const draft = { cwd: '', other: '', text: '' };
function newCard(folders) {
  const d = el('div', 'newcard');
  const sel = el('select'); sel.setAttribute('aria-label', 'Folder');
  for (const f of folders) { const o = el('option', null, f); o.value = f; sel.append(o); }
  const otherOpt = el('option', null, 'Other folder…'); otherOpt.value = ''; sel.append(otherOpt);
  sel.value = draft.cwd || folders[0] || '';
  const other = el('input'); other.placeholder = 'Full path, e.g. C:\\code\\my-app'; other.value = draft.other;
  other.hidden = sel.value !== '';
  const text = el('textarea'); text.placeholder = 'What should Claude do?'; text.value = draft.text;
  sel.onchange = () => { draft.cwd = sel.value; other.hidden = sel.value !== ''; };
  other.oninput = () => { draft.other = other.value; };
  text.oninput = () => { draft.text = text.value; };
  const go = el('button', 'send', 'Start'), cancel = el('button', null, 'Cancel');
  cancel.onclick = () => { showNew = false; renderList(lastState); };
  go.onclick = async () => {
    go.disabled = true;
    try {
      const r = await post('/api/new', { cwd: sel.value || other.value, text: text.value });
      showNew = false; draft.text = '';
      location.hash = `s=${r.sid}`;
    } catch (e) { alert(e.message); go.disabled = false; }
  };
  const btns = el('div', 'btns'); btns.append(cancel, go);
  d.append(el('b', null, 'New session'), el('label', null, 'Folder on the PC'), sel, other, el('label', null, 'First message'), text,
    el('small', 'meta', 'Runs in the background on the PC. Chat with it here.'), btns);
  return d;
}

function chip(label, n, sel, onclick) {
  const c = el('button', `chip${sel ? ' sel' : ''}`, label);
  if (n != null) c.append(el('span', 'n', n));
  c.setAttribute('aria-pressed', sel);
  c.onclick = onclick;
  return c;
}

function renderList(s) {
  if (!s) return;
  const q = $('q').value.trim().toLowerCase();
  const byProject = s.sessions.filter(x => !prefs.project || x.project === prefs.project);
  // state chips with counts (counted inside the chosen project)
  $('chips').replaceChildren(...FILTERS.map(([k, label, fn]) =>
    chip(label, byProject.filter(fn).length, prefs.filter === k, () => { prefs.filter = k; savePrefs(); renderList(lastState); })));
  // project chips only when there is more than one project
  const projects = [...new Set(s.sessions.map(x => x.project))].sort();
  $('projects').hidden = projects.length < 2;
  if (prefs.project && !projects.includes(prefs.project)) prefs.project = '';
  $('projects').replaceChildren(chip('All projects', null, !prefs.project, () => { prefs.project = ''; savePrefs(); renderList(lastState); }),
    ...projects.map(p => chip(p, null, prefs.project === p, () => { prefs.project = p; savePrefs(); renderList(lastState); })));

  const fn = (FILTERS.find(f => f[0] === prefs.filter) || FILTERS[0])[2];
  const list = byProject.filter(fn).filter(x => !q || `${x.title} ${x.cwd} ${x.last?.text || ''}`.toLowerCase().includes(q));
  const m = $('main');
  if (showNew) {
    // do not rebuild the form under the user's fingers on every poll
    const open = m.querySelector('.newcard');
    if (open && open.contains(document.activeElement)) return;
  }
  if (document.activeElement?.closest?.('.perm')) return;
  m.replaceChildren();
  if (showNew) m.append(newCard(s.folders || []));
  if (showHelp) m.append(helpCard());
  if (!s.sessions.length) m.append(el('p', 'note', 'No sessions yet. Start or use a Claude Code session on the PC.'));
  else if (!list.length) m.append(el('p', 'note', q ? `No sessions match "${q}".` : 'No sessions in this filter.'));
  // sections: what needs you first, then what is running, then the rest
  const groups = [['Needs you', list.filter(NEEDS)], ['Working', list.filter(x => x.state === 'running')],
    ['Ready', list.filter(x => !NEEDS(x) && x.state !== 'running')]].filter(g => g[1].length);
  for (const [name, rows] of groups) {
    if (groups.length > 1) m.append(el('h2', 'sec', name));
    for (const x of rows) {
      const b = el('button', `row ${x.state}`);
      const t = el('div', 't');
      t.append(el('b', null, x.title), el('span', `pill ${x.state}`, STATE[x.state] || x.state));
      b.append(t);
      if (x.need) b.append(el('div', 'need', x.need));
      else if (x.last) b.append(el('div', 'last', `${x.last.role === 'user' ? 'You: ' : x.last.role === 'tool' ? '› ' : ''}${x.last.text}`));
      b.append(el('div', 'meta', `${x.project} · ${ago(x.updated)}`));
      b.onclick = () => { location.hash = `s=${x.sid}`; };
      m.append(b);
    }
  }
}

async function loadList() {
  const s = await (await fetch('/api/state')).json();
  vapidKey = s.vapidKey; setAway(s.away);
  lastState = s;
  if (s.name) { $('title').textContent = s.name; document.title = `${s.name} Claude`; } // tells two installed copies apart
  renderList(s);
}

// Claude's replies: fenced code, **bold**, `code`, kept safe (text nodes only, no innerHTML)
const openSteps = {};
function inline(parent, s) {
  for (const tok of s.split(/(\*\*[^*\n]+\*\*|`[^`\n]+`)/)) {
    if (/^\*\*.+\*\*$/.test(tok)) parent.append(el('b', null, tok.slice(2, -2)));
    else if (/^`.+`$/.test(tok)) parent.append(el('code', null, tok.slice(1, -1)));
    else if (tok) parent.append(document.createTextNode(tok));
  }
  return parent;
}
// markdown-lite for Claude replies: fences, headings, lists, quotes, tables, **bold**, `code`. textContent only, never innerHTML.
function md(text) {
  const d = el('div', 'msg assistant');
  text.split(/(```[\s\S]*?```)/).forEach(part => {
    if (part.startsWith('```')) { d.append(el('pre', null, part.replace(/^```[^\n]*\n?/, '').replace(/```$/, ''))); return; }
    let table = null;
    for (const line of part.split('\n')) {
      const t = line.trim();
      if (/^\|.*\|$/.test(t)) {
        if (/^\|[\s:|-]+\|$/.test(t)) continue; // header separator row
        if (!table) { table = el('table'); const w = el('div', 'tbl'); w.append(table); d.append(w); }
        const tr = el('tr'); table.append(tr);
        for (const c of t.slice(1, -1).split('|')) tr.append(inline(el(table.rows.length === 1 ? 'th' : 'td'), c.trim()));
        continue;
      }
      table = null;
      let m;
      if (!t) d.append(el('div', 'gap'));
      else if ((m = t.match(/^#{1,6}\s+(.*)/))) d.append(inline(el('div', 'h'), m[1].replace(/\*\*/g, '')));
      else if ((m = line.match(/^(\s*)([-*•]|\d+[.)])\s+(.*)/))) {
        const li = el('div', 'li'); li.style.marginLeft = Math.min(m[1].length, 8) * 6 + 'px';
        li.append(el('span', 'mk', /\d/.test(m[2]) ? m[2] : '•')); li.append(inline(el('span', 'lt'), m[3])); d.append(li);
      }
      else if ((m = t.match(/^>\s?(.*)/))) d.append(inline(el('div', 'q'), m[1]));
      else d.append(inline(el('div', 'p'), line));
    }
  });
  return d;
}

async function renderChat(sid) {
  const r = await fetch(`/api/s/${sid}`);
  if (!r.ok) { $('main').replaceChildren(el('p', 'note err', 'Session not found.')); return; }
  const s = await r.json();
  $('title').textContent = s.title;
  const m = $('main');
  const nearBottom = innerHeight + scrollY >= document.body.scrollHeight - 80;
  if (document.activeElement?.closest?.('.perm')) return; // typing an answer: don't rebuild under the keyboard
  m.replaceChildren();
  const bubble = (text, ack, cls = '') => {
    const d = el('div', `msg user ${cls}`, text);
    if (ack) d.append(el('div', 'ack', ack));
    return d;
  };
  const toolEl = x => { if (!x.file) return el('div', 'msg tool', x.text); const a = el('a', 'msg tool', x.text); a.href = viewUrl(sid, x.file); a.target = '_blank'; return a; };
  for (let i = 0; i < s.msgs.length; i++) {
    const x = s.msgs[i];
    if (x.role === 'tool') {
      let j = i; while (j + 1 < s.msgs.length && s.msgs[j + 1].role === 'tool') j++;
      if (prefs.tools) {
        const run = s.msgs.slice(i, j + 1);
        if (run.length === 1) m.append(toolEl(x));
        else { // a run of steps folds into one line
          const d = el('details', 'steps'), sum = el('summary', null, `${run.length} steps · ${[...new Set(run.map(t => t.text.split(':')[0]))].join(', ')}`);
          d.open = !!openSteps[`${sid}:${i}`]; d.ontoggle = () => { openSteps[`${sid}:${i}`] = d.open; };
          d.append(sum, ...run.map(toolEl)); m.append(d);
        }
      }
      i = j; continue;
    }
    m.append(x.phone ? bubble(x.text, 'From phone · delivered ✓') : x.role === 'assistant' ? md(x.text) : el('div', `msg ${x.role}`, x.text));
  }
  // outbox = what you sent from here; show the ones the transcript does not have yet
  const seen = s.msgs.filter(x => x.role === 'user').slice(-10).map(x => x.text).join('\n\n');
  for (const o of s.outbox) {
    if (o.status === 'held') m.append(bubble(o.text, 'Held · goes in when this turn ends', 'pending'));
    else if (o.status === 'dropped') m.append(bubble(o.text, 'Not sent · Away was turned off first', 'dropped'));
    else if (o.status === 'failed') m.append(bubble(o.text, 'Not sent · could not start Claude on the PC (see server log)', 'dropped'));
    else if (!seen.includes(o.text)) m.append(bubble(o.text, 'Delivered ✓ · Claude is reading it', 'pending'));
  }
  // questions and approvals sit at the bottom, where you are reading
  s.perms.forEach(p => m.append(permCard(p)));
  // text questions (background run): answer goes back as a normal reply
  if (s.deskAsk) m.append(s.deskAsk.text ? questionCard(s.deskAsk, answers => post(`/api/s/${sid}/reply`,
    { text: Object.entries(answers).map(([q, a]) => `${q} → ${a}`).join('\n') })) : deskAskCard(s.deskAsk));
  const hint = s.state === 'approval' ? 'Claude wants approval. Allow or Deny above.'
    : s.state === 'question' ? 'Claude asks you something. Tap your answer above.'
    : s.state === 'desk' ? 'A question is open on the PC screen. Answer it there.'
    : s.state === 'running' ? 'Working… your message waits until this turn ends.'
    : 'Ready. Your message goes straight into this session.';
  $('status').textContent = flash || hint;
  $('status').className = `status ${s.state}`;
  const count = s.msgs.length + s.outbox.length + s.perms.length + (s.deskAsk ? 1 : 0);
  if (count !== lastCount && (nearBottom || lastCount < 0)) scrollTo(0, document.body.scrollHeight);
  lastCount = count;
}

async function renderFiles(sid) {
  const r = await fetch(`/api/s/${sid}/files`);
  if (!r.ok) { $('main').replaceChildren(el('p', 'note err', 'Session not found.')); return; }
  const files = await r.json();
  const m = $('main'); m.replaceChildren();
  if (!files.length) m.append(el('p', 'note', 'No files yet. Files Claude reads, writes or edits, and files you attach, show up here.'));
  for (const f of files) {
    const a = el('a', `file${f.size == null ? ' gone' : ''}`);
    if (f.size != null) { a.href = viewUrl(sid, f.path); a.target = '_blank'; }
    if (IMG.test(f.name) && f.size != null) { const img = el('img'); img.loading = 'lazy'; img.alt = ''; img.src = fileUrl(sid, f.path); a.append(img); }
    else a.append(el('div', 'ph', (f.name.split('.').pop() || 'file').slice(0, 4)));
    const info = el('div', 'info');
    info.append(el('b', null, f.name), el('small', null, `${f.tool} · ${kb(f.size)}${f.mtime ? ' · ' + ago(f.mtime) : ''}`), el('small', null, f.dir));
    a.append(info);
    m.append(a);
    if (PAGE.test(f.name) && f.size != null) { const src = el('a', 'srclink', `View ${f.name} source`); src.href = fileUrl(sid, f.path); src.target = '_blank'; m.append(src); }
  }
}

async function tick() {
  const sid = sidFromHash(), fv = !!sid && filesView();
  $('back').hidden = !sid; $('composer').hidden = !sid || fv; $('toolbar').hidden = !!sid;
  $('filesBtn').hidden = !sid; $('filesBtn').textContent = fv ? 'Chat' : 'Files'; $('newBtn').hidden = !!sid;
  if (!sid) $('title').textContent = lastState?.name || 'Sessions';
  try {
    if (sid) {
      if (!lastState) { const st = await (await fetch('/api/state')).json(); vapidKey = st.vapidKey; setAway(st.away); lastState = st; }
      if (fv) await renderFiles(sid); else await renderChat(sid);
    } else { lastCount = -1; await loadList(); }
  } catch (e) { $('main').replaceChildren(el('p', 'note err', `Cannot reach the PC: ${e.message}. Is Tailscale on and the server running?`)); }
}

// ---- header + menu ----
$('back').onclick = () => { location.hash = filesView() ? `s=${sidFromHash()}` : ''; };
$('newBtn').onclick = () => { showNew = !showNew; scrollTo(0, 0); renderList(lastState); };
$('filesBtn').onclick =() => { const sid = sidFromHash(); location.hash = filesView() ? `s=${sid}` : `s=${sid}&v=files`; };
$('attach').onclick = () => $('fileIn').click();
// upload files (picked or pasted) and put their PC paths into the message
async function attach(files) {
  const sid = sidFromHash();
  if (!files.length || !sid) return;
  const big = files.find(f => f.size > 25 * 1048576);
  if (big) return alert(`${big.name} is over 25 MB.`);
  $('attach').disabled = true;
  try {
    for (const [i, f] of files.entries()) {
      // pasted screenshots all arrive as "image.png"; number them so paths stay readable
      const name = files.length > 1 && f.name === 'image.png' ? `image-${i + 1}.png` : f.name || 'pasted.png';
      flash = `Uploading ${name}…`; tick();
      const r = await fetch(`/api/s/${sid}/upload`, { method: 'POST', headers: { 'x-ccr': '1', 'x-filename': encodeURIComponent(name) }, body: f });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || r.status);
      const t = $('text');
      t.value = `${t.value.trim() ? t.value.trim() + '\n' : ''}[Attached file: ${j.path}]\n`;
    }
    flash = `Attached ${files.length > 1 ? files.length + ' files' : files[0].name || 'image'}. Add a note and tap Send.`;
    $('text').oninput(); // grow the box so the attached path is visible
    $('text').focus();
  } catch (e) { flash = ''; alert(`Upload failed: ${e.message}`); }
  finally { $('attach').disabled = false; setTimeout(() => { flash = ''; }, 8000); tick(); }
}
$('fileIn').onchange = () => { const files = [...$('fileIn').files]; $('fileIn').value = ''; attach(files); };
$('text').addEventListener('paste', e => {
  const files = [...(e.clipboardData?.files || [])];
  if (!files.length) return; // plain text paste: leave it to the browser
  e.preventDefault();
  attach(files);
});
$('away').onclick = () => post('/api/away', { on: !away }).then(r => { setAway(r.away); tick(); }).catch(err => alert(err.message));
$('q').oninput = () => renderList(lastState);
const menu = open => { $('menu').hidden = !open; $('scrim').hidden = !open; if (open) refreshMenu(); };
$('menuBtn').onclick = () => menu($('menu').hidden);
$('scrim').onclick = () => menu(false);
function refreshMenu() {
  const perm = 'Notification' in window ? Notification.permission : 'unsupported';
  $('mAlertsVal').textContent = perm === 'granted' ? 'On ✓' : perm === 'unsupported' ? 'Add to Home Screen first' : 'Tap to enable';
  $('mToolsVal').textContent = prefs.tools ? 'Shown' : 'Hidden';
}
$('mTools').onclick = () => { prefs.tools = !prefs.tools; savePrefs(); refreshMenu(); lastCount = -1; tick(); };
$('mHelp').onclick = () => { menu(false); showHelp = true; if (sidFromHash()) location.hash = ''; else renderList(lastState); };
$('mRefresh').onclick = () => { menu(false); tick(); };

let sendId = null; // one id per typed message, kept if the send fails so a retry is not a second copy
$('send').onclick = async () => {
  const text = $('text').value.trim(), sid = sidFromHash();
  if (!text || !sid) return;
  $('send').disabled = true;
  try {
    const r = await post(`/api/s/${sid}/reply`, { text, id: sendId ||= Math.random().toString(36).slice(2) + Date.now().toString(36) });
    sendId = null;
    $('text').value = ''; $('text').style.height = '';
    flash = r.headless ? 'Started in the background on the PC.' : r.delivered ? 'Sent. Claude is working.' : 'Held. It goes in when this turn ends.';
    setTimeout(() => { flash = ''; }, 6000);
    await tick();
  } catch (e) { alert(e.message); }
  finally { $('send').disabled = false; }
};
$('text').oninput = () => { const t = $('text'); t.style.height = 'auto'; t.style.height = Math.min(t.scrollHeight, 140) + 'px'; };
addEventListener('hashchange', () => { lastCount = -1; flash = ''; scrollTo(0, 0); tick(); });

// ---- push (iOS: only works once added to the Home Screen) ----
const b64 = s => Uint8Array.from(atob((s + '='.repeat((4 - s.length % 4) % 4)).replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
$('mAlerts').onclick = async () => {
  if (!('serviceWorker' in navigator && 'PushManager' in window)) return alert('Open CC Remote from the Home Screen icon to enable alerts.');
  try {
    if (await Notification.requestPermission() !== 'granted') return alert('Alerts were not allowed. Change it in your phone settings > Notifications.');
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64(vapidKey) });
    await post('/api/subscribe', { subscription: sub.toJSON() });
    refreshMenu();
  } catch (e) { alert(`Could not enable alerts: ${e.message}`); }
};
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js');
  navigator.serviceWorker.addEventListener('message', e => { if (e.data?.url) location.href = e.data.url; });
}

tick();
// shortcut: polling every 3s while open; switch to SSE if it ever feels laggy
setInterval(() => { if (!document.hidden && $('menu').hidden) tick(); }, 3000);
