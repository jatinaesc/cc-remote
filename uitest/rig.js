// UI test rig: a throwaway cc-remote on :8797 with fake sessions in every state. Your real server and data are untouched.
// Run: node uitest/rig.js   (keeps running; Ctrl-C to stop). Writes uitest/.tmp/rig.json with the session ids.
const fs = require('fs'), path = require('path'), { spawn } = require('child_process');
const PORT = 8797, ROOT = path.join(__dirname, '..'), TMP = path.join(__dirname, '.tmp');
fs.rmSync(TMP, { recursive: true, force: true });
const P = (...a) => path.join(TMP, ...a);
for (const d of ['projects', 'uploads', 'work/site/public', 'work/app/src', 'work/notes']) fs.mkdirSync(P(d), { recursive: true });
fs.writeFileSync(P('config.json'), JSON.stringify({ login: '', folders: [P('work/site'), P('work/app')] }));
fs.writeFileSync(P('work/site/pricing.html'), '<h1>Pricing</h1>\n<p>Starter / Growth / Scale</p>\n' +
  "<script>document.body.insertAdjacentHTML('beforeend', '<p id=\"ran\">script ran</p>');" +
  "fetch('/api/state').then(() => window.apiRead = 'yes', () => window.apiRead = 'blocked');</script>\n");
fs.writeFileSync(P('work/app/src/login.ts'), 'export function login(user: string) {\n  return user.trim();\n}\n');
// 1x1 orange PNG so the Files view has an image thumbnail
fs.writeFileSync(P('work/site/public/hero.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64'));

const env = { ...process.env, CCR_PORT: String(PORT), CCR_DATA: P('data.json'), CCR_CONFIG: P('config.json'),
  CCR_PROJECTS: P('projects'), CCR_UPLOADS: P('uploads'), CCR_CLAUDE: path.join(__dirname, 'fake-claude.js'), CCR_LOGIN: '' };
const server = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
server.stdout.pipe(process.stdout); server.stderr.pipe(process.stderr);
const kids = [server];
const quit = () => { for (const k of kids) try { k.kill(); } catch {} process.exit(0); };
process.on('SIGINT', quit); process.on('SIGTERM', quit);

const base = `http://127.0.0.1:${PORT}`;
const post = (p, b) => fetch(base + p, { method: 'POST', headers: { 'x-ccr': '1', 'content-type': 'application/json' }, body: JSON.stringify(b) });
// hook(): run the real hook.js like Claude Code does. Blocking ones (permission/question/listen) stay open.
const hook = (input, extra = []) => new Promise(res => {
  const c = spawn(process.execPath, [path.join(ROOT, 'hook.js'), ...extra], { env });
  kids.push(c);
  let out = '', err = '';
  c.stdout.on('data', d => (out += d)); c.stderr.on('data', d => (err += d));
  c.on('exit', code => res({ code, out, err }));
  c.stdin.end(JSON.stringify(input));
});

const ago = m => new Date(Date.now() - m * 60e3).toISOString();
function session(sid, cwd, title, rows) {
  const dir = P('projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(dir, { recursive: true });
  const tp = path.join(dir, `${sid}.jsonl`);
  const lines = [{ type: 'ai-title', aiTitle: title }, ...rows].map(r => JSON.stringify({ cwd, sessionId: sid, ...r }));
  fs.writeFileSync(tp, lines.join('\n') + '\n');
  return { session_id: sid, cwd, transcript_path: tp };
}
const user = (text, m) => ({ type: 'user', timestamp: ago(m), message: { role: 'user', content: text } });
const said = (text, m) => ({ type: 'assistant', timestamp: ago(m), message: { role: 'assistant', content: [{ type: 'text', text }] } });
const tool = (name, input, m, id = 't' + Math.random()) => ({ type: 'assistant', timestamp: ago(m), message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });

const ID = { pricing: '11111111-0000-4000-8000-000000000001', login: '11111111-0000-4000-8000-000000000002',
  deploy: '11111111-0000-4000-8000-000000000003', db: '11111111-0000-4000-8000-000000000004',
  notes: '11111111-0000-4000-8000-000000000005', bg: '11111111-0000-4000-8000-000000000006' };

(async () => {
  await new Promise(r => server.stdout.once('data', r));
  await post('/api/away', { on: true });
  const site = P('work/site'), app = P('work/app'), notes = P('work/notes');

  // working: mid-turn, long text + file tools
  const a = session(ID.pricing, site, 'Pricing page redesign mockups', [
    user('Redesign the pricing page. Three tiers, monthly/yearly toggle, and make the agency tab clearer.', 30),
    said('Sir, plan:\n1. Read the current page.\n2. Build 3 visual directions in one HTML file with a switcher.\n3. Screenshot each at 375 and 1280 px.\n\nStarting now.', 29),
    tool('Read', { file_path: P('work/site/pricing.html') }, 29),
    tool('Read', { file_path: P('work/site/public/hero.png') }, 28),
    tool('Bash', { command: 'npx playwright screenshot http://localhost:3000/pricing shot-375.png --viewport-size=375,812' }, 27),
    said('A very long line to check wrapping: ' + 'pricing-card-tier-starter-growth-scale-enterprise-'.repeat(4), 2),
    said([
      '## Three directions ready', '', 'Sir, mockups done. Summary:', '',
      '- **A — Clean:** white cards, one accent colour.',
      '- **B — Bold:** dark hero, big price numbers.',
      '  - toggle sits above the cards',
      '- **C — Agency first:** agency tab on the left.', '',
      '| Option | Best at 375px | Risk |', '|---|---|---|',
      '| A | yes | looks plain |', '| B | yes | heavy on mobile |', '| C | no | tab wraps |', '',
      '> Pick one and I will build it.', '',
      'File: `site/pricing-mockups.html`', '',
      '```bash', 'open site/pricing-mockups.html', '```',
    ].join('\n'), 1),
  ]);
  await hook({ ...a, hook_event_name: 'UserPromptSubmit', prompt: 'go' });

  // ready + open desk tab (listener): a phone message wakes it, and the "tab" answers in the same transcript
  const b = session(ID.login, app, 'Fix login bug on Safari', [
    user('Login fails on Safari when the email has spaces.', 50),
    tool('Edit', { file_path: P('work/app/src/login.ts'), old_string: 'user', new_string: 'user.trim()' }, 48),
    said('Fixed: the email is trimmed before the check. Tests pass 12 of 12.', 47),
  ]);
  await hook({ ...b, hook_event_name: 'Stop', last_assistant_message: 'Fixed' });
  (async function deskTab() { // simulates an open Claude Code tab with the async --listen hook
    for (;;) {
      const r = await hook({ ...b, hook_event_name: 'Stop' }, ['--listen']);
      if (r.code !== 2) return;
      // same rows real Claude Code writes for one rewake: the text lands in 3 places, the phone must show it once
      const wrap = `<task-notification>\n<summary>Stop hook feedback</summary>\n</task-notification>\n<system-reminder>\nStop hook blocking error from command "Stop": ${r.err}\n</system-reminder>`;
      fs.appendFileSync(b.transcript_path, [
        { type: 'queue-operation', operation: 'enqueue', timestamp: new Date().toISOString(), content: wrap },
        { type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: wrap } },
        { type: 'api-request-blob', timestamp: new Date().toISOString(), content: `<system-reminder>${wrap}</system-reminder>` },
        said(`Desk tab woke up and got: "${r.err.split('\n\n').pop()}"`, 0),
      ].map(x => JSON.stringify({ cwd: app, sessionId: ID.login, ...x })).join('\n') + '\n');
      await hook({ ...b, hook_event_name: 'Stop' });
      console.log('[rig] desk tab woke:', r.err.split('\n\n').pop());
    }
  })();

  // needs approval: permission prompt waiting for the phone
  const c = session(ID.deploy, P('work/app'), 'Deploy script for staging', [
    user('Deploy the API to staging.', 10), said('Running the deploy script.', 9)]);
  await hook({ ...c, hook_event_name: 'UserPromptSubmit', prompt: 'deploy' });
  hook({ ...c, hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'bash scripts/deploy.sh --env staging --migrate' } })
    .then(r => console.log('[rig] permission answered:', r.out));

  // question via hook (Away on): buttons on the phone
  const d = session(ID.db, app, 'Choose database for analytics', [
    user('Set up analytics storage.', 6), said('Two choices before I start.', 5)]);
  await hook({ ...d, hook_event_name: 'UserPromptSubmit', prompt: 'analytics' });
  hook({ ...d, hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', tool_input: { questions: [
    { question: 'Which database?', header: 'DB', multiSelect: false, options: [
      { label: 'Postgres (Recommended)', description: 'Already in the stack' }, { label: 'ClickHouse', description: 'Faster for big analytics' }] },
    { question: 'Which events to track?', header: 'Events', multiSelect: true, options: [
      { label: 'Page views', description: '' }, { label: 'Sign-ups', description: '' }, { label: 'Payments', description: '' }] }] } })
    .then(r => console.log('[rig] question answered:', r.out));

  // question open at the desk (old tab, no hook): read-only on the phone. Found by discovery only (no hooks).
  session(ID.notes, notes, 'Research notes on competitors', [
    user('Summarise the competitor notes.', 15), said('Before I write it up:', 14),
    tool('AskUserQuestion', { questions: [{ question: 'How long should the summary be?', header: 'Length', multiSelect: false,
      options: [{ label: 'One page', description: '' }, { label: 'Bullet list', description: '' }] }] }, 14, 'askdesk1')]);

  // background run that asked in text (ccr-ask block): buttons, answer runs the fake claude
  const f = session(ID.bg, site, 'Button colour (background run)', [
    user('Message from the user, sent from their phone:\n\nMake the CTA button stand out', 4),
    said('Sir, one question below.\n\n```ccr-ask\n' + JSON.stringify({ questions: [{ question: 'Which colour for the CTA?', header: 'Colour', multiSelect: false,
      options: [{ label: 'Orange', description: 'Brand colour' }, { label: 'Blue', description: 'Calmer' }] }] }) + '\n```', 3)]);
  await hook({ ...f, hook_event_name: 'Stop', last_assistant_message: 'question' });

  fs.writeFileSync(P('rig.json'), JSON.stringify({ base, ids: ID, folders: [site, app] }, null, 2));
  console.log(`[rig] ready on ${base}`);
})().catch(e => { console.error(e); quit(); });
