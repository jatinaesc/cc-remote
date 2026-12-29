// Self-test: node --test test.js
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const { parse, PHONE } = require('./transcript');

test('transcript parser keeps chat, drops noise', () => {
  const lines = [
    { type: 'ai-title', aiTitle: 'My task' },
    { type: 'user', message: { content: '<command-name>/clear</command-name>' } },
    { type: 'user', isMeta: true, message: { content: 'meta' } },
    { type: 'user', message: { content: 'hello' } },
    { type: 'user', message: { content: [{ type: 'tool_result', content: 'x' }] } },
    { type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'h' }, { type: 'text', text: 'hi' }, { type: 'tool_use', name: 'Bash', input: { command: 'ls' } }] } },
    { type: 'assistant', isSidechain: true, message: { content: [{ type: 'text', text: 'sub' }] } },
    { type: 'user', isMeta: true, message: { content: 'Stop hook feedback:\n' + PHONE + 'from my phone' } },
  ].map(JSON.stringify).join('\n') + '\n{"broken';
  const r = parse(lines);
  assert.equal(r.title, 'My task');
  assert.deepEqual(r.msgs.map(m => [m.role, m.text, !!m.phone]),
    [['user', 'hello', false], ['assistant', 'hi', false], ['tool', 'Bash: ls', false], ['user', 'from my phone', true]]);
});

test('read() tails big files and still finds an early title', () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ccr-')), 't.jsonl');
  const pad = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'x'.repeat(1000) }] } });
  fs.writeFileSync(f, [JSON.stringify({ type: 'ai-title', aiTitle: 'Early' }), ...Array(3000).fill(pad),
    JSON.stringify({ type: 'user', cwd: 'D:\\p', message: { content: 'last question' } })].join('\n'));
  const r = require('./transcript').read(f, 5);
  assert.equal(r.title, 'Early');
  assert.equal(r.cwd, 'D:\\p');
  assert.equal(r.msgs.at(-1).text, 'last question');
});

test('hook <-> server round trip', async t => {
  const port = 18787, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccr-'));
  const env = { ...process.env, CCR_PORT: port, CCR_DATA: path.join(dir, 'data.json'), CCR_LOGIN: 'me@github' };
  const srv = spawn(process.execPath, ['server.js'], { cwd: __dirname, env });
  t.after(() => srv.kill());
  await new Promise(r => srv.stdout.once('data', r));
  const base = `http://127.0.0.1:${port}`;
  const post = (p, b, h = {}) => fetch(base + p, { method: 'POST', headers: { 'x-ccr': '1', 'content-type': 'application/json', ...h }, body: JSON.stringify(b) });
  const hook = input => new Promise(res => {
    const c = spawn(process.execPath, ['hook.js'], { cwd: __dirname, env });
    let out = ''; c.stdout.on('data', d => (out += d)); c.on('exit', () => res(out));
    c.stdin.end(JSON.stringify(input));
  });
  const sid = 'abc-123', common = { session_id: sid, cwd: 'D:\\proj', transcript_path: path.join(dir, 't.jsonl') };
  fs.writeFileSync(common.transcript_path, ''); // fresh file = a live session, so busy replies are held

  // access guards
  const status = headers => new Promise(r => require('http').get({ port, path: '/api/state', headers }, x => { x.resume(); r(x.statusCode); }));
  assert.equal(await status({ host: 'evil.com' }), 403); // DNS rebinding
  assert.equal(await status({ host: 'pc.tail1.ts.net' }), 403); // no tailnet login
  assert.equal(await status({ host: 'pc.tail1.ts.net', 'tailscale-user-login': 'me@github' }), 200);
  assert.equal((await fetch(base + '/api/away', { method: 'POST', body: '{"on":true}' })).status, 403); // no CSRF header

  // a finished turn never holds the tab, Away on or off
  assert.equal(await hook({ ...common, hook_event_name: 'UserPromptSubmit', prompt: 'x' }), '');
  assert.equal(await hook({ ...common, hook_event_name: 'Stop' }), '');
  await post('/api/away', { on: true });
  assert.equal(await hook({ ...common, hook_event_name: 'Stop', last_assistant_message: 'done' }), '');

  // reply while busy is held (Away off too), then delivered at the next Stop
  await post('/api/away', { on: false });
  const outbox = async () => (await (await fetch(`${base}/api/s/${sid}`)).json()).outbox.map(o => `${o.text}:${o.status}`);
  await hook({ ...common, hook_event_name: 'UserPromptSubmit', prompt: 'busy' });
  assert.equal((await (await post(`/api/s/${sid}/reply`, { text: 'then lint', id: 'm1' })).json()).queued, true);
  assert.equal((await (await post(`/api/s/${sid}/reply`, { text: 'then lint', id: 'm1' })).json()).duplicate, true); // phone retried the request
  assert.deepEqual(await outbox(), ['then lint:held']);
  assert.match(JSON.parse(await hook({ ...common, hook_event_name: 'Stop' })).reason, /then lint/);
  assert.deepEqual(await outbox(), ['then lint:delivered']);
  await post('/api/away', { on: true });

  // approval: deny from phone
  const perm = hook({ ...common, hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'rm x' } });
  await new Promise(r => setTimeout(r, 300));
  const p = (await (await fetch(`${base}/api/state`)).json()).perms[0];
  assert.equal(p.text, 'rm x');
  await post(`/api/perm/${p.id}`, { allow: false });
  assert.equal(JSON.parse(await perm).hookSpecificOutput.decision.behavior, 'deny');

  // question picker answered from phone: answers come back to Claude as the deny reason
  const ask = hook({ ...common, hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion',
    tool_input: { questions: [{ question: 'Pick a colour?', header: 'Colour', multiSelect: false, options: [{ label: 'Red' }, { label: 'Blue' }] }] } });
  await new Promise(r => setTimeout(r, 300));
  const q = (await (await fetch(`${base}/api/state`)).json()).perms[0];
  assert.equal(q.questions[0].options[1].label, 'Blue');
  assert.equal((await post(`/api/perm/${q.id}`, { answers: {} })).status, 400); // unanswered is refused
  await post(`/api/perm/${q.id}`, { answers: { 'Pick a colour?': 'Blue' } });
  const qo = JSON.parse(await ask).hookSpecificOutput;
  assert.equal(qo.permissionDecision, 'deny');
  assert.match(qo.permissionDecisionReason, /Pick a colour\? → Blue/);

  // Away off hands a waiting permission back to the desk dialog (empty output)
  const perm2 = hook({ ...common, hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'ls' } });
  await new Promise(r => setTimeout(r, 300));
  await post('/api/away', { on: false });
  assert.equal(await perm2, '');

  // open idle desk tab: async listener hook is woken with the phone text (exit 2 + stderr), even with Away off
  await hook({ ...common, hook_event_name: 'Stop' }); // Away off -> idle
  const woke = new Promise(res => {
    const c = spawn(process.execPath, ['hook.js', '--listen'], { cwd: __dirname, env });
    let err = ''; c.stderr.on('data', d => (err += d)); c.on('exit', code => res({ code, err }));
    c.stdin.end(JSON.stringify({ ...common, hook_event_name: 'Stop' }));
  });
  await new Promise(r => setTimeout(r, 300));
  assert.equal((await (await post(`/api/s/${sid}/reply`, { text: 'wake up' })).json()).woke, true);
  const w = await woke;
  assert.equal(w.code, 2);
  assert.match(w.err, /sent from their phone:\n\nwake up/);

  // files: only files this session touched are served; html comes back as inert text
  const touched = path.join(dir, 'page.html'), secret = path.join(dir, 'secret.txt');
  fs.writeFileSync(touched, '<script>alert(1)</script>'); fs.writeFileSync(secret, 'nope');
  fs.writeFileSync(common.transcript_path, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Write', input: { file_path: touched } }] } }) + '\n');
  const file = p => fetch(`${base}/api/file?sid=${sid}&path=${encodeURIComponent(p)}`);
  const ok = await file(touched);
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get('content-type'), /^text\/plain/);
  assert.match(ok.headers.get('content-security-policy'), /sandbox/);
  // render=1: the page runs, but in an opaque-origin sandbox (no allow-same-origin)
  const view = await fetch(`${base}/api/file?sid=${sid}&render=1&path=${encodeURIComponent(touched)}`);
  assert.match(view.headers.get('content-type'), /^text\/html/);
  assert.match(view.headers.get('content-security-policy'), /^sandbox allow-scripts/);
  assert.doesNotMatch(view.headers.get('content-security-policy'), /allow-same-origin/);
  assert.equal((await fetch(`${base}/api/file?sid=${sid}&render=1&path=${encodeURIComponent(secret)}`)).status, 404);
  assert.equal((await file(secret)).status, 404);
  assert.equal((await file(path.join(__dirname, 'data.json'))).status, 404);
  // upload from phone, then it is listed and downloadable
  const up = await (await fetch(`${base}/api/s/${sid}/upload`, { method: 'POST', headers: { 'x-ccr': '1', 'x-filename': encodeURIComponent('../../evil name.png') }, body: 'PNGDATA' })).json();
  assert.ok(up.path.startsWith(path.join(__dirname, 'uploads', sid)), 'upload stays in its folder');
  assert.equal(await (await file(up.path)).text(), 'PNGDATA');
  assert.ok((await (await fetch(`${base}/api/s/${sid}/files`)).json()).some(f => f.path === up.path));
  fs.rmSync(path.join(__dirname, 'uploads', sid), { recursive: true });
});

test('hook exits silently when server is down', async () => {
  const c = spawn(process.execPath, ['hook.js'], { cwd: __dirname, env: { ...process.env, CCR_PORT: 18799 } });
  let out = ''; c.stdout.on('data', d => (out += d));
  c.stdin.end('{"hook_event_name":"Stop","session_id":"x"}');
  const code = await new Promise(r => c.on('exit', r));
  assert.equal(code, 0); assert.equal(out, '');
});

test('open question picker is tracked until answered', () => {
  const ask = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'a1', name: 'AskUserQuestion', input: { questions: [{ question: 'Q?', options: [] }] } }] } });
  const done = JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a1', content: 'x' }] } });
  assert.equal(parse(ask).ask.questions[0].question, 'Q?');
  assert.equal(parse(ask + '\n' + done).ask, null);
});

test('background-run text question shows as buttons until a phone reply', () => {
  const q = { questions: [{ question: 'Colour?', options: [{ label: 'Red' }, { label: 'Blue' }] }] };
  const ask = JSON.stringify({ type: 'assistant', uuid: 'u1', message: { content: [{ type: 'text', text: 'Pick one.\n```ccr-ask\n' + JSON.stringify(q) + '\n```' }] } });
  const r = parse(ask);
  assert.equal(r.ask.text, true);
  assert.equal(r.ask.questions[0].options[1].label, 'Blue');
  assert.equal(r.msgs[0].text, 'Pick one.'); // JSON hidden
  const reply = JSON.stringify({ type: 'user', message: { content: PHONE + 'Colour? → Blue' } });
  assert.equal(parse(ask + '\n' + reply).ask, null);
});

test('one phone message woken into a desk tab shows once (Claude Code writes it in 3 rows)', () => {
  // real shape: queue-operation + user + api-request-blob rows, each with the hook feedback text
  const wrap = `<task-notification>\n<summary>Stop hook feedback</summary>\n</task-notification>\n<system-reminder>\nStop hook blocking error from command "Stop": ${PHONE}hello there\n</system-reminder>`;
  const rows = [
    { type: 'queue-operation', content: wrap },
    { type: 'user', message: { role: 'user', content: wrap } },
    { type: 'api-request-blob', content: '<system-reminder>' + wrap + '</system-reminder>' },
    { type: 'attachment', attachment: { type: 'async_hook_response', content: wrap } },
  ].map(JSON.stringify).join('\n');
  const phone = parse(rows).msgs.filter(m => m.phone);
  assert.deepEqual(phone.map(m => m.text), ['hello there']);
  // the same text sent twice on purpose, with a reply between, stays twice
  const again = rows + '\n' + JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } }) + '\n' + JSON.stringify({ type: 'user', message: { content: wrap } });
  assert.equal(parse(again).msgs.filter(m => m.phone).length, 2);
});

test('install-hooks: folder with spaces, re-run keeps 7, --uninstall removes only ours', () => {
  const { execFileSync, execSync } = require('child_process');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ccr-inst-'));
  const home = path.join(tmp, 'home'), app = path.join(tmp, 'my apps', 'cc remote');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(app, { recursive: true });
  for (const f of ['install-hooks.js', 'hook.js']) fs.copyFileSync(path.join(__dirname, f), path.join(app, f));
  const settings = path.join(home, '.claude', 'settings.json');
  fs.writeFileSync(settings, JSON.stringify({ theme: 'dark', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] } }));
  const env = { ...process.env, HOME: home, USERPROFILE: home, CCR_PORT: '18798' };
  const run = (...a) => execFileSync(process.execPath, [path.join(app, 'install-hooks.js'), ...a], { env, encoding: 'utf8' });
  const cmds = () => Object.values(JSON.parse(fs.readFileSync(settings, 'utf8')).hooks || {}).flat().flatMap(e => e.hooks.map(h => h.command));
  run(); assert.match(run(), /7 cc-remote hook entries \(expected 7\)/);
  const ours = cmds().filter(c => c.includes('cc remote/hook.js'));
  assert.equal(ours.length, 7);
  // the command must run from a shell despite the spaces (hook exits 0 when no server)
  execSync(ours[0], { env, input: '{}', stdio: ['pipe', 'ignore', 'pipe'] });
  assert.match(run('--uninstall'), /0 cc-remote hook entries left/);
  const left = JSON.parse(fs.readFileSync(settings, 'utf8'));
  assert.deepEqual(cmds(), ['echo mine']);
  assert.equal(left.theme, 'dark');
});

test('a network request cannot pose as this PC, and an unasked-for claude -p is ignored', async t => {
  const port = 18789, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccr-'));
  const srv = spawn(process.execPath, ['server.js'], { cwd: __dirname, env: { ...process.env, CCR_PORT: port, CCR_DATA: path.join(dir, 'data.json'), CCR_LOGIN: 'me@github', CCR_PROJECTS: dir } });
  t.after(() => srv.kill());
  await new Promise(r => srv.stdout.once('data', r));
  const call = (method, p, headers, body = '{}') => new Promise(r => { const q = require('http').request({ port, path: p, method, agent: false, headers: { 'x-ccr': '1', ...headers } }, x => { x.resume(); r(x.statusCode); }); method === 'POST' ? q.end(body) : q.end(); });
  // what `tailscale serve` sends on when a tailnet caller sets Host: localhost
  const posing = { host: 'localhost', 'x-forwarded-host': 'localhost', 'tailscale-user-login': 'other@github' };
  assert.equal(await call('GET', '/api/state', posing), 403);
  assert.equal(await call('POST', '/api/new', posing), 403);
  assert.equal(await call('POST', '/hook/event', posing), 403);
  // empty Host from the caller: the proxy sends its own target as Host and an empty X-Forwarded-Host
  for (const mark of ['x-forwarded-host', 'x-forwarded-for', 'x-forwarded-proto', 'tailscale-user-login'])
    assert.equal(await call('POST', '/api/new', { host: `127.0.0.1:${port}`, [mark]: '' }), 403, `empty ${mark}`);
  assert.equal(await call('GET', '/api/state', { host: 'pc.tail1.ts.net', 'x-forwarded-host': 'pc.tail1.ts.net', 'tailscale-user-login': 'me@github' }), 200);
  assert.equal(await call('GET', '/api/state', { host: `127.0.0.1:${port}` }), 200);
  // a background run cc-remote did not start never becomes a session
  await call('POST', '/hook/event', { host: 'localhost', 'x-ccr-headless': '1' }, '{"session_id":"plugin-run","hook_event_name":"SessionStart"}');
  assert.deepEqual((await (await fetch(`http://127.0.0.1:${port}/api/state`)).json()).sessions, []);
});

test('--profile: own port, path, name, config folder and hooks', async t => {
  const { execFileSync } = require('child_process');
  const name = `test-${process.pid}`, home = path.join(__dirname, 'profiles', name), port = 18790;
  const claudeDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ccr-')), 'claude-two');
  fs.mkdirSync(path.join(claudeDir, 'projects', 'p'), { recursive: true }); fs.mkdirSync(home, { recursive: true });
  const seen = path.join(claudeDir, 'env.txt'), fake = path.join(claudeDir, 'fake.js');
  fs.writeFileSync(fake, `require('fs').writeFileSync(${JSON.stringify(seen)}, String(process.env.CLAUDE_CONFIG_DIR))`);
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ name: 'Two', port, claudeDir, claude: fake, login: 'me@github' }));
  const env = { ...process.env, CLAUDE_CONFIG_DIR: 'wrong' };
  for (const k of ['CCR_PORT', 'CCR_CONFIG', 'CCR_DATA', 'CCR_PROJECTS', 'CLAUDE_CODE_ENTRYPOINT']) delete env[k];
  const srv = spawn(process.execPath, ['server.js', '--profile', name], { cwd: __dirname, env });
  t.after(async () => { srv.kill(); await new Promise(r => srv.once('exit', r)); fs.rmSync(home, { recursive: true }); });
  await new Promise(r => srv.stdout.once('data', r));
  const base = `http://127.0.0.1:${port}`;

  const root = await fetch(`${base}/`, { redirect: 'manual' });
  assert.equal(root.headers.get('location'), `/${name}/`);
  assert.match(await (await fetch(`${base}/${name}/`)).text(), /<title>CC Remote/);
  const man = await (await fetch(`${base}/manifest.json`)).json();
  assert.deepEqual([man.name, man.scope, man.start_url], ['Two Claude', `/${name}/`, `/${name}/`]);
  assert.equal((await fetch(base + man.icons[0].src)).headers.get('content-type'), 'image/png');

  // the installer writes to this profile's folder, keeps a clean backup across re-runs, and its command finds the port
  const settings = path.join(claudeDir, 'settings.json');
  fs.writeFileSync(settings, '{"theme":"dark"}');
  const run = () => execFileSync(process.execPath, ['install-hooks.js', '--profile', name], { cwd: __dirname, env, encoding: 'utf8' });
  run(); assert.match(run(), /7 cc-remote hook entries \(expected 7\)/);
  assert.equal(fs.readFileSync(settings + '.cc-remote.bak', 'utf8'), '{"theme":"dark"}');
  const cmd = JSON.parse(fs.readFileSync(settings, 'utf8')).hooks.SessionStart[0].hooks[0].command;
  const hook = (sid, dir) => require('child_process').execSync(cmd, { env, stdio: ['pipe', 'pipe', 'pipe'],
    input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: sid, cwd: claudeDir, transcript_path: path.join(dir, 'projects', 'p', `${sid}.jsonl`) }) });
  hook('mine', claudeDir); hook('other-config-folder', path.join(os.homedir(), '.claude'));
  assert.deepEqual((await (await fetch(`${base}/api/state`)).json()).sessions.map(s => s.sid), ['mine']);

  // a background run uses this profile's Claude, not whichever one the server was started from
  await fetch(`${base}/api/new`, { method: 'POST', headers: { 'x-ccr': '1' }, body: JSON.stringify({ cwd: claudeDir, text: 'hi' }) });
  for (let i = 0; i < 50 && !fs.existsSync(seen); i++) await new Promise(r => setTimeout(r, 100));
  assert.equal(fs.readFileSync(seen, 'utf8'), claudeDir);
});

test('phone scripts parse (no build step would catch a typo)', () => {
  for (const f of ['app.js', 'sw.js']) new (require('vm').Script)(fs.readFileSync(path.join(__dirname, 'public', f), 'utf8'), { filename: f });
});
