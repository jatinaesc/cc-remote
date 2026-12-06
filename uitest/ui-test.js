// Automated phone-UI test: drives the page in a real browser (bsk, iPhone 14 emulation) against the fake rig.
// 1) node uitest/rig.js   (in another terminal)   2) node uitest/ui-test.js
// Screenshots go to uitest/.tmp/shots/. Exit code 1 if any check fails.
const { execFileSync } = require('child_process');
const fs = require('fs'), path = require('path');
const BSK = process.env.BSK || path.join(require('os').homedir(), '.local', 'bin', 'bsk.exe');
const BROWSER = process.env.BSK_BROWSER || '6758329e';
const env = { ...process.env, BSK_SCOPE: 'ccr-uitest' };
const rig = JSON.parse(fs.readFileSync(path.join(__dirname, '.tmp', 'rig.json'), 'utf8'));
const { base, ids } = rig;
const SHOTS = path.join(__dirname, '.tmp', 'shots'); fs.mkdirSync(SHOTS, { recursive: true });

const bsk = (...a) => execFileSync(BSK, a, { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60e3 });
const sleep = ms => new Promise(r => setTimeout(r, ms));
// every page action needs a fresh observation from cooperate sync (shared-tab policy)
function js(expr, tries = 3) {
  try {
    const s = JSON.parse(bsk('cooperate', 'sync', '--json'));
    return JSON.parse(bsk('evaluate', '--context', s.context_id, '--observation', s.observation_id, '--json', expr)).value;
  } catch (e) { // page mid-reload: try again
    if (tries <= 1) throw e;
    execFileSync(process.execPath, ['-e', 'setTimeout(()=>{},800)']);
    return js(expr, tries - 1);
  }
}
const q = sel => `document.querySelector(${JSON.stringify(sel)})`;
const text = sel => js(`(${q(sel)}||{}).textContent||''`);
const clickText = (sel, t) => js(`(()=>{const e=[...document.querySelectorAll(${JSON.stringify(sel)})].find(x=>x.textContent.includes(${JSON.stringify(t)}));if(!e)return false;e.click();return true})()`);
const type = (sel, v) => js(`(()=>{const e=${q(sel)};e.focus();e.value=${JSON.stringify(v)};e.dispatchEvent(new Event('input',{bubbles:true}));e.blur();return true})()`);
const go = hash => { js(`location.hash=${JSON.stringify(hash)},1`); };
const api = p => fetch(base + p).then(r => r.json());
async function until(fn, what, ms = 15e3) {
  const t0 = Date.now();
  for (;;) {
    // the test tab sits in a background window (document.hidden), where the page pauses its 3s poll: refresh by hand
    js("typeof tick === 'function' && tick(), 1"); await sleep(400);
    const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error(`timed out: ${what}`); await sleep(500); }
}
let n = 0;
const shot = name => bsk('screenshot', '--out', path.join(SHOTS, `${String(++n).padStart(2, '0')}-${name}.png`));

const results = [];
async function check(name, fn) {
  try { await fn(); results.push(['PASS', name]); console.log('PASS', name); }
  catch (e) { results.push(['FAIL', name, e.message]); console.log('FAIL', name, '-', e.message); }
}
const ok = (c, msg) => { if (!c) throw new Error(msg); };
// a message you sent must show exactly once: count your bubbles holding this text
const bubbles = t => js(`[...document.querySelectorAll('.msg.user')].filter(e=>e.textContent.includes(${JSON.stringify(t)})).length`);
const once = (t, where) => { const c = bubbles(t); ok(c === 1, `"${t}" shows ${c} times ${where}`); };
const noSideScroll = where => ok(js(`document.documentElement.scrollWidth <= innerWidth`), `sideways scroll on ${where}`);
async function onceAfterReload(t) {
  js('location.reload(),1'); await sleep(2000);
  await until(() => bubbles(t) >= 1, `"${t}" after reload`);
  once(t, 'after reload');
}

(async () => {
  // fresh tab state: iPhone 14 viewport, cache-busting load
  try { bsk('open', `${base}/?t=${Date.now()}`, '--browser', BROWSER); } catch {} // open may report a sync race; the sync below settles it
  { const o = JSON.parse(bsk('cooperate', 'sync', '--json')); bsk('emulate', '--device', 'iphone-14', '--context', o.context_id, '--observation', o.observation_id); }
  js(`localStorage.removeItem('ccr'),location.replace(${JSON.stringify(base + '/?t=' + Date.now())}),1`);
  await sleep(2500);

  await check('list: sections, no big cards, need lines', async () => {
    await until(() => js(`document.querySelectorAll('.row').length`) === 6, '6 rows');
    const secs = JSON.parse(js(`JSON.stringify([...document.querySelectorAll('h2.sec')].map(e=>e.textContent))`));
    ok(secs.join() === 'Needs you,Working,Ready', `sections ${secs}`);
    ok(js(`document.querySelectorAll('main .perm').length`) === 0, 'permission/question cards should not be on the list');
    const rows = JSON.parse(js(`JSON.stringify([...document.querySelectorAll('.row')].map(r=>r.innerText))`)).join('\n');
    for (const want of ['Approve Bash: bash scripts/deploy.sh', 'Question: Which database?', 'Answer at the PC: How long', 'Question: Which colour for the CTA?'])
      ok(rows.includes(want), `missing need line "${want}"`);
    ok(text('#chips').includes('Ready'), 'filter chip "Ready"');
    shot('list');
  });

  await check('list: search and filter', async () => {
    type('#q', 'safari');
    ok(js(`document.querySelectorAll('.row').length`) === 1, 'search "safari" -> 1 row');
    type('#q', '');
    clickText('#chips .chip', 'Needs you');
    await until(() => js(`document.querySelectorAll('.row').length`) === 4, 'Needs you -> 4 rows');
    clickText('#chips .chip', 'All');
  });

  await check('chat: hash link opens the session (push-alert link)', async () => {
    js(`location.replace(${JSON.stringify(`${base}/?t=${Date.now()}#s=${ids.pricing}`)}),1`);
    await until(() => text('#title') === 'Pricing page redesign mockups', 'title');
    ok(js(`document.getElementById('composer').hidden`) === false, 'composer visible');
  });

  await check('chat: folded tool steps, status line, long text wraps', async () => {
    ok(text('details.steps summary').startsWith('3 steps'), `steps: ${text('details.steps summary')}`);
    ok(text('#status').startsWith('Working'), `status: ${text('#status')}`);
    ok(js(`document.documentElement.scrollWidth <= innerWidth`), 'no sideways scroll');
    ok(text('.msg.assistant .h') === 'Three directions ready', 'heading rendered');
    ok(js(`[...document.querySelectorAll('.msg.assistant')].pop().querySelectorAll('.li').length`) === 4, 'four list items');
    ok(js(`document.querySelectorAll('.msg.assistant table tr').length`) === 4, 'table: header + 3 rows');
    ok(!text('main').includes('|---'), 'no raw table markdown');
    ok(js(`getComputedStyle(document.querySelector('.msg.assistant')).fontSize`) === '17px', 'reading size 17px');
    shot('chat-working');
  });

  await check('chat: message to a busy session is held', async () => {
    type('#text', 'also check dark mode');
    js(`(()=>{const b=document.getElementById('send');b.click();b.click();return 1})()`); // double tap
    await until(() => text('main').includes('Held · goes in when this turn ends'), 'held bubble');
    await sleep(800);
    once('also check dark mode', 'after a double tap');
    const held = (await api(`/api/s/${ids.pricing}`)).outbox.filter(o => o.text === 'also check dark mode');
    ok(held.length === 1, `server holds ${held.length} copies`);
    ok(js(`document.getElementById('text').value`) === '', 'input cleared after send');
  });

  await check('chat: retried request (same message id) is one message', async () => {
    const send = () => js(`fetch('/api/s/${ids.pricing}/reply',{method:'POST',headers:{'x-ccr':'1','content-type':'application/json'},body:JSON.stringify({text:'retry me',id:'fixed-id-1'})}).then(r=>r.json()).then(j=>!!j.duplicate)`);
    ok(send() === false, 'first send is not a duplicate');
    ok(send() === true, 'second send with same id flagged duplicate');
    await until(() => bubbles('retry me') >= 1, 'retry bubble');
    once('retry me', 'after a retried request');
  });

  await check('files: list with image thumbnail', async () => {
    go(`s=${ids.pricing}&v=files`);
    await until(() => js(`document.querySelectorAll('a.file').length`) >= 2, 'files');
    ok(js(`!!document.querySelector('a.file img')`), 'thumbnail');
    shot('files');
  });

  await check('files: html opens as a working page in a sandbox, source link kept', async () => {
    go(`s=${ids.pricing}&v=files`);
    await until(() => js(`!!document.querySelector('a.srclink')`), 'source link');
    const href = js(`[...document.querySelectorAll('a.file')].find(a => a.textContent.includes('pricing.html')).getAttribute('href')`);
    ok(href.includes('render=1'), `page link: ${href}`);
    ok(!js(`document.querySelector('a.srclink').getAttribute('href')`).includes('render=1'), 'source link is plain');
    js(`location.href = ${JSON.stringify(href)}, 1`);
    await sleep(1500);
    ok(js(`document.getElementById('ran')?.textContent || ''`) === 'script ran', 'script in the page ran');
    shot('html-page');
    ok(js(`window.apiRead || 'pending'`) === 'blocked', `page could not read the API: ${js(`window.apiRead || 'pending'`)}`);
    js(`location.href = ${JSON.stringify(base + '/#s=' + ids.pricing)}, 1`);
    await sleep(1500);
  });

  await check('chat: pasted image uploads and its path goes in the message', async () => {
    go(`s=${ids.pricing}`);
    await until(() => js(`!document.getElementById('composer').hidden`), 'composer');
    js(`document.getElementById('text').value = '', 1`);
    const paste = (file) => js(`(()=>{const dt=new DataTransfer();${file
      ? `dt.items.add(new File([new Uint8Array([137,80,78,71])],'image.png',{type:'image/png'}));`
      : `dt.setData('text/plain','hello');`}const e=new ClipboardEvent('paste',{clipboardData:dt,bubbles:true,cancelable:true});document.getElementById('text').dispatchEvent(e);return e.defaultPrevented})()`);
    ok(paste(false) === false, 'text paste left to the browser');
    ok(paste(true) === true, 'image paste handled');
    await until(() => js(`document.getElementById('text').value`).includes('[Attached file:'), 'path in message');
    ok(js(`document.getElementById('text').value`).includes('image.png'), 'file name kept');
    shot('pasted-image');
    js(`document.getElementById('text').value = '', 1`);
  });

  await check('approval: Allow from the phone', async () => {
    go(`s=${ids.deploy}`);
    await until(() => text('main').includes('Approve Bash?'), 'perm card');
    ok(text('#status').includes('approval'), `status: ${text('#status')}`);
    shot('approval');
    clickText('.perm button', 'Allow');
    await until(async () => (await api('/api/state')).perms.every(p => p.sid !== ids.deploy), 'permission answered');
  });

  await check('question (hook): single + multi select, Send answers', async () => {
    go(`s=${ids.db}`);
    await until(() => text('main').includes('Which events to track?'), 'question card');
    clickText('.perm .opt', 'Postgres');
    clickText('.perm .opt', 'Page views');
    clickText('.perm .opt', 'Payments');
    ok(js(`document.querySelectorAll('.perm .opt.on').length`) === 3, 'three options picked');
    shot('question');
    clickText('.perm button', 'Send answers');
    await until(async () => (await api('/api/state')).perms.length === 0, 'question answered');
  });

  await check('question open at the PC: read-only', async () => {
    go(`s=${ids.notes}`);
    await until(() => text('main').includes('How long should the summary be?'), 'desk card');
    ok(js(`document.querySelectorAll('.perm button').length`) === 0, 'no answer buttons');
    ok(text('#status').includes('PC screen'), `status: ${text('#status')}`);
  });

  await check('question (background run): answer runs the session', async () => {
    go(`s=${ids.bg}`);
    await until(() => text('main').includes('Which colour for the CTA?'), 'text question card');
    ok(!text('main').includes('ccr-ask'), 'raw JSON hidden');
    clickText('.perm .opt', 'Orange');
    clickText('.perm button', 'Send answers');
    await until(() => text('main').includes('Fake reply to: Which colour for the CTA? → Orange'), 'background reply', 25e3);
    once('Which colour for the CTA? → Orange', 'after a background run');
    ok(!text('main').includes('Claude asks'), 'answered question card gone');
    shot('bg-answered');
    await onceAfterReload('Which colour for the CTA? → Orange');
  });

  await check('open desk tab: phone message wakes it (in sync)', async () => {
    go(`s=${ids.login}`);
    await until(() => text('#status').startsWith('Ready'), 'ready');
    type('#text', 'please also add a test');
    js(`document.getElementById('send').click(),1`);
    await until(() => text('main').includes('Desk tab woke up and got: "please also add a test"'), 'tab woke and answered');
    ok(text('main').includes('From phone · delivered ✓'), 'phone bubble from transcript');
    once('please also add a test', 'after waking the desk tab');
    shot('desk-woke');
    await onceAfterReload('please also add a test');
  });

  await check('open desk tab: second message wakes it again, each shows once', async () => {
    await until(async () => (await api(`/api/s/${ids.login}`)).state === 'idle', 'tab back at prompt');
    type('#text', 'and update the changelog');
    js(`document.getElementById('send').click(),1`);
    await until(() => text('main').includes('Desk tab woke up and got: "and update the changelog"'), 'second wake');
    once('please also add a test', 'after second wake');
    once('and update the changelog', 'after second wake');
    noSideScroll('desk chat');
  });

  await check('new session from the phone: question, answer, reply', async () => {
    go('');
    await until(() => js(`document.querySelectorAll('.row').length`) >= 6, 'list');
    js(`document.getElementById('newBtn').click(),1`);
    await until(() => js(`!!document.querySelector('.newcard')`), 'new card');
    type('.newcard textarea', 'ask me about the button');
    shot('new');
    clickText('.newcard button', 'Start');
    await until(() => text('main').includes('Which colour for the button?'), 'question from new session', 25e3);
    clickText('.perm .opt', 'Blue');
    clickText('.perm button', 'Send answers');
    await until(() => text('main').includes('Fake reply to: Which colour for the button? → Blue'), 'reply', 25e3);
    once('ask me about the button', 'in a new session');
    once('Which colour for the button? → Blue', 'in a new session');
    noSideScroll('new session chat');
  });

  await check('list: no sideways scroll, every row still listed', async () => {
    go('');
    await until(() => js(`document.querySelectorAll('.row').length`) >= 7, '7 rows (6 + new)');
    noSideScroll('list');
  });

  const failed = results.filter(r => r[0] === 'FAIL');
  console.log(`\n${results.length - failed.length} of ${results.length} passed. Screenshots: ${SHOTS}`);
  process.exit(failed.length ? 1 : 0);
})().catch(e => { console.error('ABORT', e.message); process.exit(1); });
